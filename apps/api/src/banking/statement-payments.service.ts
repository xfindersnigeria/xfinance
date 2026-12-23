import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '@/prisma/prisma.service';
import { BullmqService } from '@/bullmq/bullmq.service';
import { CacheService } from '@/cache/cache.service';
import { round2 } from '@/lib/money.util';
import { BulkRowError, parseImportDate } from '@/lib/bulk-import.util';
import { StatementPaymentRowDto, StatementPaymentsDto } from './dto/statement-payments.dto';

export interface OpenDocument {
  id: string;
  number: string;
  party: string;
  date: Date;
  dueDate: Date;
  total: number;
  paid: number;
  outstanding: number;
  status: string;
}

const short = (s: string, n = 12) => createHash('sha1').update(s).digest('hex').slice(0, n);

/**
 * Bank statement lines that settle invoices (money in) or bills (money out).
 *
 * The statement import used to book every credit as new income, which counts the sale twice
 * when it was already invoiced. Here a line is allocated across one or more open documents
 * instead: one payment record per document, posted by the same jobs as a payment entered by
 * hand. A line's payments share one reference so they can be recognised as one bank movement.
 *
 * Safe to retry: payment ids and numbers are derived from the import id + row key + document,
 * so a repeated request never creates a second payment.
 */
@Injectable()
export class StatementPaymentsService {
  private readonly logger = new Logger(StatementPaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly bullmq: BullmqService,
    private readonly cache: CacheService,
  ) {}

  /** Unpaid and part-paid documents of this entity, newest first, with what is still owed */
  async openDocuments(
    entityId: string,
    kind: 'invoice' | 'bill',
    search = '',
    limit = 50,
  ): Promise<OpenDocument[]> {
    const take = Math.min(Math.max(limit, 1), 200);
    const q = search.trim();
    if (kind === 'invoice') {
      const invoices = await this.prisma.invoice.findMany({
        where: {
          entityId,
          status: { in: ['Sent', 'Partial', 'Overdue'] },
          ...(q
            ? {
                OR: [
                  { invoiceNumber: { contains: q, mode: 'insensitive' } },
                  { customerName: { contains: q, mode: 'insensitive' } },
                  { customer: { name: { contains: q, mode: 'insensitive' } } },
                  { customer: { companyName: { contains: q, mode: 'insensitive' } } },
                ],
              }
            : {}),
        },
        include: { customer: { select: { name: true, companyName: true } } },
        orderBy: { invoiceDate: 'desc' },
        take,
      });
      const paid = await this.paidByDocument('invoice', invoices.map((i) => i.id));
      return invoices
        .map((i) => {
          const p = paid.get(i.id) ?? 0;
          return {
            id: i.id,
            number: i.invoiceNumber,
            party: i.customer?.companyName || i.customer?.name || i.customerName || 'Customer',
            date: i.invoiceDate,
            dueDate: i.dueDate,
            total: i.total,
            paid: p,
            outstanding: round2(i.total - p),
            status: i.status,
          };
        })
        .filter((d) => d.outstanding > 0.004);
    }
    const bills = await this.prisma.bills.findMany({
      where: {
        entityId,
        status: { in: ['unpaid', 'partial'] },
        ...(q
          ? {
              OR: [
                { billNumber: { contains: q, mode: 'insensitive' } },
                { vendorName: { contains: q, mode: 'insensitive' } },
                { vendor: { name: { contains: q, mode: 'insensitive' } } },
              ],
            }
          : {}),
      },
      include: { vendor: { select: { name: true } } },
      orderBy: { billDate: 'desc' },
      take,
    });
    const paid = await this.paidByDocument('bill', bills.map((b) => b.id));
    return bills
      .map((b) => {
        const p = paid.get(b.id) ?? 0;
        return {
          id: b.id,
          number: b.billNumber,
          party: b.vendor?.name || b.vendorName || 'Vendor',
          date: b.billDate,
          dueDate: b.dueDate,
          total: b.total,
          paid: p,
          outstanding: round2(b.total - p),
          status: b.status,
        };
      })
      .filter((d) => d.outstanding > 0.004);
  }

  private async paidByDocument(kind: 'invoice' | 'bill', ids: string[]): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    if (!ids.length) return out;
    if (kind === 'invoice') {
      const rows = await this.prisma.paymentReceived.groupBy({
        by: ['invoiceId'],
        where: { invoiceId: { in: ids } },
        _sum: { amount: true },
      });
      rows.forEach((r) => out.set(r.invoiceId, r._sum.amount ?? 0));
    } else {
      const rows = await this.prisma.paymentMade.groupBy({
        by: ['billId'],
        where: { billId: { in: ids } },
        _sum: { amount: true },
      });
      rows.forEach((r) => r.billId && out.set(r.billId, r._sum.amount ?? 0));
    }
    return out;
  }

  async record(dto: StatementPaymentsDto, entityId: string, groupId: string, userId?: string) {
    const bank = await this.prisma.account.findUnique({ where: { id: dto.accountId }, select: { id: true, entityId: true } });
    if (!bank) throw new NotFoundException('Bank account not found');
    if (bank.entityId !== entityId) throw new ForbiddenException('Account does not belong to this entity');

    const failed: BulkRowError[] = [];
    const importedKeys: string[] = [];
    let imported = 0;
    let alreadyImported = 0;
    const jobs: { name: string; data: any; opts?: any }[] = [];
    const touchedInvoices = new Set<string>();

    for (const row of dto.rows) {
      try {
        const result = await this.recordRow(dto.importId, row, dto.accountId, entityId, groupId, userId);
        result.jobs.forEach((j) => jobs.push(j));
        result.invoiceIds.forEach((i) => touchedInvoices.add(i));
        if (result.created === 0) alreadyImported++;
        else imported++;
        importedKeys.push(row.key);
      } catch (e: any) {
        failed.push({ row: row.key, message: e?.response?.message ?? e?.message ?? 'Could not record this payment' });
      }
    }

    if (jobs.length) {
      try {
        await this.bullmq.addBulkJobs(jobs);
      } catch (e) {
        // The payments exist; posting can be retried from the failed-postings lists
        this.logger.error(`Queueing statement payment postings failed: ${(e as Error)?.message}`);
      }
    }
    for (const id of touchedInvoices) await this.refreshInvoiceStatus(id);
    await this.cache.invalidateEntityDashboardCache(entityId);

    return { importId: dto.importId, imported, alreadyImported, failed, importedKeys };
  }

  private async recordRow(
    importId: string,
    row: StatementPaymentRowDto,
    accountId: string,
    entityId: string,
    groupId: string,
    userId?: string,
  ): Promise<{ created: number; jobs: { name: string; data: any; opts?: any }[]; invoiceIds: string[] }> {
    const date = parseImportDate(row.date);
    if (!date) throw new BadRequestException(`Date "${row.date}" is not valid`);

    const ids = row.allocations.map((a) => a.documentId);
    if (new Set(ids).size !== ids.length) throw new BadRequestException('The same document is allocated twice in one row');
    const total = round2(row.allocations.reduce((s, a) => s + a.amount, 0));
    if (total > round2(row.amount) + 0.004) {
      throw new BadRequestException(`Allocated ${total} is more than the statement line (${row.amount})`);
    }

    const rowRef = `STM-${short(`${importId}|${row.key}`, 10).toUpperCase()}`;
    const reference = row.reference?.trim() || rowRef;
    const note = [row.description?.trim(), `From bank statement line ${rowRef}`].filter(Boolean).join(' - ').slice(0, 500);

    const jobs: { name: string; data: any; opts?: any }[] = [];
    const invoiceIds: string[] = [];
    let created = 0;

    if (row.kind === 'invoice') {
      const invoices = await this.prisma.invoice.findMany({ where: { id: { in: ids }, entityId } });
      if (invoices.length !== ids.length) throw new BadRequestException('An invoice was not found in this entity');
      const paid = await this.paidByDocument('invoice', ids);

      await this.prisma.$transaction(async (tx) => {
        for (const a of row.allocations) {
          const inv = invoices.find((i) => i.id === a.documentId)!;
          const id = `spr_${short(`${importId}|${row.key}|${a.documentId}`, 24)}`;
          if (await tx.paymentReceived.findUnique({ where: { id }, select: { id: true } })) continue; // already recorded
          if (inv.status === 'Draft') throw new BadRequestException(`Invoice ${inv.invoiceNumber} is a draft`);
          const outstanding = round2(inv.total - (paid.get(inv.id) ?? 0));
          if (a.amount > outstanding + 0.004) {
            throw new BadRequestException(`Invoice ${inv.invoiceNumber}: ${a.amount} is more than the ${outstanding} still owed`);
          }
          const paymentNumber = `PAY-${short(id, 10).toUpperCase()}`;
          await tx.paymentReceived.create({
            data: {
              id,
              paymentNumber,
              invoiceId: inv.id,
              amount: a.amount,
              total: inv.total,
              currency: inv.currency,
              paidAt: date,
              paymentMethod: 'Bank Transfer',
              depositTo: accountId,
              reference,
              note,
              entityId,
              groupId,
              postingStatus: 'Pending',
            },
          });
          // Same entry the manual payment form writes, so the invoice timeline shows it
          await tx.invoiceActivity.create({
            data: {
              invoiceId: inv.id,
              groupId,
              activityType: 'PaymentReceived',
              description: `Payment received - ${a.amount}`,
              performedBy: userId ?? null,
              metadata: { amount: a.amount, reference, source: 'bank statement' },
            },
          });
          created++;
          invoiceIds.push(inv.id);
          jobs.push({
            name: 'post-payment-journal',
            data: { paymentId: id, paymentData: { amount: a.amount, paymentNumber, bankAccountId: accountId, entityId, groupId } },
            opts: { jobId: `post-payment-${id}`, attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
          });
        }
      });
    } else {
      const bills = await this.prisma.bills.findMany({ where: { id: { in: ids }, entityId } });
      if (bills.length !== ids.length) throw new BadRequestException('A bill was not found in this entity');
      const paid = await this.paidByDocument('bill', ids);
      const apAccount = await this.prisma.account.findFirst({ where: { code: '2110-01', entityId }, select: { id: true } });
      if (!apAccount) throw new BadRequestException('Accounts Payable account (2110-01) not found for this entity');

      await this.prisma.$transaction(async (tx) => {
        for (const a of row.allocations) {
          const bill = bills.find((b) => b.id === a.documentId)!;
          const id = `spm_${short(`${importId}|${row.key}|${a.documentId}`, 24)}`;
          if (await tx.paymentMade.findUnique({ where: { id }, select: { id: true } })) continue;
          if (bill.status === 'draft') throw new BadRequestException(`Bill ${bill.billNumber} is a draft`);
          const outstanding = round2(bill.total - (paid.get(bill.id) ?? 0));
          if (a.amount > outstanding + 0.004) {
            throw new BadRequestException(`Bill ${bill.billNumber}: ${a.amount} is more than the ${outstanding} still owed`);
          }
          await tx.paymentMade.create({
            data: {
              id,
              billId: bill.id,
              vendorId: bill.vendorId,
              paymentDate: date,
              amount: a.amount,
              paymentMethod: 'Bank_Transfer',
              entityId,
              groupId,
              accountId,
              reference,
              note,
            },
          });
          created++;
          jobs.push({
            name: 'post-payment-made-journal',
            data: {
              paymentMadeId: id,
              paymentData: { reference, entityId, groupId, billId: bill.id, amount: a.amount, paymentAccountId: accountId, apAccountId: apAccount.id },
            },
            opts: { jobId: `post-paymade-${id}`, attempts: 3, backoff: { type: 'exponential', delay: 5000 } },
          });
        }
      });
    }
    return { created, jobs, invoiceIds };
  }

  /** Paid when the payments cover the total (to the kobo), Partial when some money is in */
  private async refreshInvoiceStatus(invoiceId: string) {
    const inv = await this.prisma.invoice.findUnique({ where: { id: invoiceId }, select: { total: true, status: true } });
    if (!inv) return;
    const agg = await this.prisma.paymentReceived.aggregate({ where: { invoiceId }, _sum: { amount: true } });
    const paid = agg._sum.amount ?? 0;
    const status = paid >= inv.total - 0.004 ? 'Paid' : paid > 0 ? 'Partial' : inv.status;
    if (status !== inv.status) await this.prisma.invoice.update({ where: { id: invoiceId }, data: { status } });
  }
}

