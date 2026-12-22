import { createId } from '@paralleldrive/cuid2';
import { round2 } from '@/lib/money.util';
import { BulkRowError, importRowId, parseImportDate, rowKeyOf } from '../../lib/bulk-import.util';
import { PrismaService } from '@/prisma/prisma.service';
import { HttpException, HttpStatus, Injectable, Logger, BadRequestException } from '@nestjs/common';
import { CreateReceiptDto, UpdateReceiptDto, BulkImportReceiptsDto } from './dto/receipt.dto';
import { GetReceiptsQueryDto } from './dto/get-receipts-query.dto';
import { GetReceiptsResponseDto } from './dto/get-receipts-response.dto';
import { ReceiptStatus, PaymentMethod } from 'prisma/generated/enums';
import { generateRandomInvoiceNumber } from '@/auth/utils/helper';
import { BullmqService } from '@/bullmq/bullmq.service';
import { CacheService } from '@/cache/cache.service';
import { computeDocumentTotals, resolveDocumentTax } from '../sales-tax.util';
import { DocumentEmailService } from '@/email/document-email.service';

@Injectable()
export class ReceiptService {
  private readonly logger = new Logger(ReceiptService.name);

  constructor(
    private prisma: PrismaService,
    private bullmqService: BullmqService,
    private cacheService: CacheService,
    private documentEmail: DocumentEmailService,
  ) {}

  /** Email a receipt to any address (e.g. a walk-in customer at the till) */
  async emailReceipt(receiptId: string, entityId: string, to: string) {
    const { via } = await this.documentEmail.sendReceiptEmail(receiptId, entityId, to);
    return { data: { to, via }, message: `Receipt sent to ${to}`, statusCode: 200 };
  }

  async createReceipt(body: CreateReceiptDto, entityId: string, groupId: string) {
    try {
      const receiptNumber = generateRandomInvoiceNumber({ prefix: 'RCT' });
      const { items, depositTo, taxRate: requestedTaxRate, taxName: requestedTaxName, ...receiptData } = body;

      if (!depositTo) {
        throw new BadRequestException('depositTo (cash/bank account) is required');
      }

      // Fetch item details to check for taxable items and determine type
      // (only for real, non-free-text line items)
      const realItemIds = (items || [])
        .map((i) => i.itemId)
        .filter((id): id is string => !!id);
      const itemDetails =
        realItemIds.length > 0
          ? await this.prisma.items.findMany({
              where: {
                id: { in: realItemIds },
                entityId,
              },
              select: {
                id: true,
                isTaxable: true,
                type: true,
              },
            })
          : [];

      // Calculate item totals and receipt totals
      const taxLines: Array<{ total: number; taxable: boolean }> = [];
      const receiptItemsData = (items || []).map((item) => {
        const itemDetail = itemDetails.find((i) => i.id === item.itemId);
        const total = item.rate * item.quantity;
        // Free-text lines have no catalog flag — the user's rate applies to them
        taxLines.push({ total, taxable: item.itemId ? !!itemDetail?.isTaxable : true });
        return {
          itemId: item.itemId || undefined,
          itemName: item.itemId ? undefined : item.itemName,
          rate: item.rate,
          quantity: item.quantity,
          total,
        };
      });
      
      // Tax the user picked, or the entity default (Settings → Tax)
      const docTax = await resolveDocumentTax(this.prisma, entityId, {
        taxRate: requestedTaxRate,
        taxName: requestedTaxName,
      });
      const { subtotal, tax, total } = computeDocumentTotals(taxLines, docTax.rate, docTax.inclusive);
      const taxRate = docTax.rate;

      // Create receipt and items in a transaction
      const result = await this.prisma.$transaction(async (tx) => {
        const receipt = await tx.receipt.create({
          data: {
            ...receiptData,
            entityId,
            groupId,
            receiptNumber,
            subtotal,
            tax,
            taxRate,
            taxName: docTax.name,
            taxInclusive: docTax.inclusive,
            total,
            depositTo,
          },
          include: {
            receiptItem: { include: { item: true } },
          },
        });

        // Create receipt items
        const receiptItems = await Promise.all(
          receiptItemsData.map((item) =>
            tx.receiptItem.create({
              data: {
                ...item,
                receiptId: receipt.id,
              },
              include: { item: true },
            })
          )
        );

        return { ...receipt, receiptItem: receiptItems };
      });

      // Queue posting job if status is Completed
      if (receiptData.status === ReceiptStatus.Completed) {
        try {
          await this.bullmqService.addJob('post-receipt-journal', {
            receiptId: result.id,
            receiptData: {
              receiptNumber: result.receiptNumber,
              entityId,
              groupId,
              subtotal,
              tax,
              total,
              depositTo,
              items: receiptItemsData,
            },
          });
          this.logger.log(
            `Queued journal posting job for receipt ${result.receiptNumber}`,
          );
          // "Receipt Emails" switch — to the saved customer's email, in the background
          void this.documentEmail.autoSendReceipt(result.id, entityId);
        } catch (queueError) {
          this.logger.error(
            `Failed to queue receipt journal posting: ${queueError instanceof Error ? queueError.message : String(queueError)}`,
          );
          // Don't throw - receipt is already created, job will retry
        }
      }

      await this.cacheService.invalidateEntityDashboardCache(entityId);
      return result;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      throw new HttpException(
        `${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  async getEntityReceipts(
    entityId: string,
    query: GetReceiptsQueryDto,
  ): Promise<any> {
    try {
      const page = query.page || 1;
      const limit = query.limit || 10;
      const skip = (page - 1) * limit;

      const whereClause: any = { entityId };
      if (query.status) whereClause.status = query.status;
      if (query.paymentMethod) whereClause.paymentMethod = query.paymentMethod;
      if (query.search) {
        whereClause.customer = {
          name: {
            contains: query.search,
            mode: 'insensitive',
          },
        };
      }

      // Paginated receipts
      const [receipts, totalCount] = await Promise.all([
        this.prisma.receipt.findMany({
          where: whereClause,
          include: {
            customer: true,
            receiptItem: { include: { item: true } },
          },
          skip,
          take: Number(limit),
          orderBy: { date: 'desc' },
        }),
        this.prisma.receipt.count({ where: whereClause }),
      ]);

      // Aggregates for filtered set
      const aggregate = await this.prisma.receipt.aggregate({
        _sum: { total: true },
        _count: { _all: true },
        where: whereClause,
      });

      const totalSales = aggregate._sum.total ?? 0;
      const totalReceipts = aggregate._count._all ?? 0;

      // Today's sales
      const now = new Date();
      const startOfDay = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        0,
        0,
        0,
      );
      const endOfDay = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        23,
        59,
        59,
      );

      const todaysWhere = {
        ...whereClause,
        date: { gte: startOfDay, lte: endOfDay },
      };
      const todaysAggregate = await this.prisma.receipt.aggregate({
        _sum: { total: true },
        where: todaysWhere,
      });
      const todaysSales = todaysAggregate._sum.total ?? 0;

      const averageReceiptValue =
        totalReceipts > 0 ? Math.round(totalSales / totalReceipts) : 0;

      const transformed = receipts.map((r) => ({
        ...r,
        id: r.id,
        customerId: r.customerId,
        customerName: r.customer?.name || r.customerName,
        date: r.date.toISOString(),
        items: r.receiptItem, // Return structured items
        createdAt: r.createdAt.toISOString(),
      }));

      const totalPages = Math.ceil(totalCount / limit);

      return {
        receipts: transformed,
        stats: {
          totalReceipts,
          totalSales,
          todaysSales,
          averageReceiptValue,
        },
        totalCount,
        totalPages,
        currentPage: page,
        limit,
      };
    } catch (error) {
      throw new HttpException(`${error instanceof Error ? error.message : String(error)}`, HttpStatus.BAD_REQUEST);
    }
  }

  async getReceiptById(receiptId: string, entityId: string) {
    try {
      const receipt = await this.prisma.receipt.findUnique({
        where: { id: receiptId },
        include: {
          customer: true,
          receiptItem: { include: { item: true } },
        },
      });

      if (!receipt) {
        throw new HttpException('Receipt not found', HttpStatus.NOT_FOUND);
      }

      if (receipt.entityId !== entityId) {
        throw new HttpException(
          'You do not have permission to access this receipt',
          HttpStatus.FORBIDDEN,
        );
      }

      return receipt;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(`${error instanceof Error ? error.message : String(error)}`, HttpStatus.BAD_REQUEST);
    }
  }

  async updateReceipt(
    receiptId: string,
    entityId: string,
    body: UpdateReceiptDto,
  ) {
    try {
      const receipt = await this.prisma.receipt.findUnique({
        where: { id: receiptId },
      });

      if (!receipt) {
        throw new HttpException('Receipt not found', HttpStatus.NOT_FOUND);
      }

      if (receipt.entityId !== entityId) {
        throw new HttpException(
          'You do not have permission to update this receipt',
          HttpStatus.FORBIDDEN,
        );
      }

      const { items, taxRate: requestedTaxRate, taxName: requestedTaxName, ...receiptData } = body;

      const realItemIds = (items || []).map((i) => i.itemId).filter((id): id is string => !!id);
      const itemDetails = realItemIds.length > 0
        ? await this.prisma.items.findMany({
            where: { id: { in: realItemIds }, entityId },
            select: { id: true, isTaxable: true },
          })
        : [];

      // Calculate new receipt items and totals
      const taxLines: Array<{ total: number; taxable: boolean }> = [];
      const receiptItemsData = (items || []).map((item) => {
        const total = item.rate * item.quantity;
        const itemDetail = itemDetails.find((i) => i.id === item.itemId);
        taxLines.push({ total, taxable: item.itemId ? !!itemDetail?.isTaxable : true });
        return {
          itemId: item.itemId || undefined,
          itemName: item.itemId ? undefined : item.itemName,
          rate: item.rate,
          quantity: item.quantity,
          total,
        };
      });
      // Keep the receipt's own rate and pricing basis unless the user picks another tax
      const taxChanged = requestedTaxRate !== undefined && requestedTaxRate !== null;
      const taxRate = taxChanged ? requestedTaxRate : receipt.taxRate;
      const taxName = taxChanged ? requestedTaxName?.trim() || null : receipt.taxName;
      const { subtotal, tax, total } = computeDocumentTotals(taxLines, taxRate, receipt.taxInclusive);

      // Replace all receipt items and update receipt in a transaction
      const updatedReceipt = await this.prisma.$transaction(async (tx) => {
        // Delete all existing items for this receipt
        await tx.receiptItem.deleteMany({ where: { receiptId } });

        // Create new items
        await Promise.all(
          receiptItemsData.map((item) =>
            tx.receiptItem.create({
              data: {
                ...item,
                receiptId,
              },
            })
          )
        );

        // Update receipt
        const updated = await tx.receipt.update({
          where: { id: receiptId },
          data: {
            ...receiptData,
            subtotal,
            tax,
            taxRate,
            taxName,
            total,
          },
          include: {
            customer: true,
            receiptItem: { include: { item: true } },
          },
        });

        return updated;
      });
      await this.cacheService.invalidateEntityDashboardCache(entityId);
      return updatedReceipt;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(`${error instanceof Error ? error.message : String(error)}`, HttpStatus.BAD_REQUEST);
    }
  }

  async toggleReceiptStatus(receiptId: string, entityId: string, groupId: string) {
    try {
      const receipt = await this.prisma.receipt.findUnique({
        where: { id: receiptId },
        include: { receiptItem: { include: { item: true } } },
      });

      if (!receipt) {
        throw new HttpException('Receipt not found', HttpStatus.NOT_FOUND);
      }

      if (receipt.entityId !== entityId) {
        throw new HttpException(
          'You do not have permission to update this receipt',
          HttpStatus.FORBIDDEN,
        );
      }

      // Toggle status between Void and Completed
      const newStatus =
        receipt.status === ReceiptStatus.Void
          ? ReceiptStatus.Completed
          : ReceiptStatus.Void;

      const updatedReceipt = await this.prisma.receipt.update({
        where: { id: receiptId },
        data: { status: newStatus },
        include: {
          customer: true,
          receiptItem: { include: { item: true } },
        },
      });

      // Queue posting job if transitioning to Completed
      if (receipt.status !== ReceiptStatus.Completed && newStatus === ReceiptStatus.Completed) {
        try {
          const itemsForPosting = receipt.receiptItem.map((ri) => ({
            itemId: ri.itemId,
            storeItemId: ri.storeItemId,
            costPrice: ri.costPrice,
            quantity: ri.quantity,
            rate: ri.rate,
            total: ri.total,
          }));

          await this.bullmqService.addJob('post-receipt-journal', {
            receiptId,
            receiptData: {
              receiptNumber: receipt.receiptNumber,
              entityId,
              groupId,
              subtotal: receipt.subtotal,
              tax: receipt.tax,
              total: receipt.total,
              depositTo: receipt.depositTo,
              items: itemsForPosting,
            },
          });
          this.logger.log(
            `Queued journal posting job for receipt ${receipt.receiptNumber}`,
          );
        } catch (queueError) {
          this.logger.error(
            `Failed to queue receipt journal posting: ${queueError instanceof Error ? queueError.message : String(queueError)}`,
          );
          // Don't throw - receipt status is already updated, job will retry
        }
      }

      await this.cacheService.invalidateEntityDashboardCache(entityId);
      return updatedReceipt;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        `${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }

  async bulkImportReceipts(
    body: BulkImportReceiptsDto,
    entityId: string,
    groupId: string,
  ) {
    try {
      if (!body.items || body.items.length === 0) {
        throw new HttpException('No items provided', HttpStatus.BAD_REQUEST);
      }

      const depositAccount = await this.prisma.account.findUnique({
        where: { id: body.depositTo },
      });
      if (!depositAccount) {
        throw new HttpException('Deposit account not found', HttpStatus.NOT_FOUND);
      }
      if (depositAccount.entityId !== entityId) {
        throw new HttpException(
          'Deposit account does not belong to this entity',
          HttpStatus.FORBIDDEN,
        );
      }

      // Per-row validation: bad rows are reported, never abort the batch.
      const importId = body.importId || createId();
      const errors: BulkRowError[] = [];
      const valid: { id: string; rowKey: string; amount: number; receipt: any; item: any }[] = [];
      const seen = new Set<string>();

      // Income accounts picked per row must be this entity's Revenue accounts
      const wantedIncome = [...new Set(body.items.map((i) => i?.incomeAccountId).filter((x): x is string => !!x))];
      const revenueIds = new Set(
        wantedIncome.length
          ? (
              await this.prisma.account.findMany({
                where: { id: { in: wantedIncome }, entityId, subCategory: { category: { type: { name: 'Revenue' } } } },
                select: { id: true },
              })
            ).map((a) => a.id)
          : [],
      );

      body.items.forEach((item, index) => {
        const rowKey = rowKeyOf(item ?? {}, index);
        const fail = (message: string) => errors.push({ row: rowKey, message });
        if (!item) return fail('Empty row');
        if (seen.has(rowKey)) return fail('Duplicate row key in this request');
        seen.add(rowKey);
        const date = parseImportDate(item.date);
        if (!date) return fail(`Invalid date "${item.date ?? ''}" — use YYYY-MM-DD`);
        const amount = round2(Number(item.amount));
        if (!Number.isFinite(amount) || amount <= 0) return fail('Amount must be greater than zero');
        if (!item.description || !String(item.description).trim()) return fail('Description is required');
        if (item.incomeAccountId && !revenueIds.has(item.incomeAccountId)) {
          return fail('Income account not found, or it is not a revenue account of this entity');
        }

        const id = importRowId('brct', importId, rowKey);
        valid.push({
          id,
          rowKey,
          amount,
          receipt: {
            id,
            date,
            receiptNumber: generateRandomInvoiceNumber({ prefix: 'BRCT' }),
            paymentMethod: 'Bank_Transfer' as any,
            depositTo: body.depositTo,
            subtotal: amount,
            tax: 0,
            total: amount,
            status: 'Completed' as any,
            customerName: item.customerName || undefined,
            incomeAccountId: item.incomeAccountId || undefined,
            entityId,
            groupId,
          },
          item: {
            id: `${id}_i`,
            itemName: item.reference
              ? `${item.description} — Ref: ${item.reference}`
              : item.description,
            rate: amount,
            quantity: 1,
            total: amount,
            receiptId: id,
          },
        });
      });

      // Rows already written by an earlier attempt are skipped, so a retry is safe.
      const existing = new Set(
        (
          await this.prisma.receipt.findMany({
            where: { id: { in: valid.map((v) => v.id) }, entityId },
            select: { id: true },
          })
        ).map((r) => r.id),
      );
      const fresh = valid.filter((v) => !existing.has(v.id));

      if (fresh.length) {
        // Receipts and their lines land together or not at all.
        await this.prisma.$transaction([
          this.prisma.receipt.createMany({
            data: fresh.map((v) => v.receipt),
            skipDuplicates: true,
          }),
          this.prisma.receiptItem.createMany({
            data: fresh.map((v) => v.item),
            skipDuplicates: true,
          }),
        ]);
        await this.bullmqService.addBulkJobs(
          fresh.map((v) => ({
            name: 'post-receipt-journal',
            data: {
              receiptId: v.id,
              receiptData: {
                receiptNumber: v.receipt.receiptNumber,
                entityId,
                groupId,
                subtotal: v.amount,
                tax: 0,
                total: v.amount,
                depositTo: body.depositTo,
                incomeAccountId: v.receipt.incomeAccountId ?? null,
                items: [{ quantity: 1, rate: v.amount, total: v.amount }],
              },
            },
            opts: { jobId: `post-receipt-${v.id}` },
          })),
        );
        await this.cacheService.invalidateEntityDashboardCache(entityId);
      }

      return {
        importId,
        imported: fresh.length,
        alreadyImported: existing.size,
        failed: errors,
        total: fresh.reduce((sum, v) => sum + v.amount, 0),
        importedKeys: valid.map((v) => v.rowKey),
        message: errors.length
          ? `${fresh.length} income receipt(s) imported, ${errors.length} row(s) need fixing`
          : `${fresh.length} income receipt(s) imported and queued for posting`,
      };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new HttpException(
        `Bulk import failed: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.BAD_REQUEST,
      );
    }
  }
}
