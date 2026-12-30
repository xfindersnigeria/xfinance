import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CacheService } from '@/cache/cache.service';
import { generateJournalReference } from '@/auth/utils/helper';
import { round2 } from '@/lib/money.util';
import { BulkRowError, importRowId, parseImportDate, rowKeyOf } from '@/lib/bulk-import.util';
import { postJournalToLedger } from '../ledger/ledger-post.util';

export type OwnerEntryKind = 'contribution' | 'drawing' | 'transfer';
export type CorrectKind = OwnerEntryKind | 'expense' | 'income';
const CORRECT_KINDS: CorrectKind[] = ['contribution', 'drawing', 'transfer', 'expense', 'income'];
const KIND_LABEL: Record<CorrectKind, string> = {
  contribution: 'Owner contribution',
  drawing: 'Owner drawing',
  transfer: 'Bank transfer',
  expense: 'Expense',
  income: 'Income',
};
const ACCOUNT_PROMPT: Record<CorrectKind, string> = {
  contribution: 'an equity account',
  drawing: 'an equity account',
  transfer: 'the other bank account',
  expense: 'an expense account',
  income: 'an income account',
};

export interface OwnerEntryItem {
  key?: string;
  date: string;
  description: string;
  amount: number;
  kind: OwnerEntryKind;
  /** Equity account for a contribution / drawing */
  equityAccountId?: string;
  /** Transfer between two of the entity's own bank accounts: which way money moved on THIS statement */
  direction?: 'in' | 'out';
  /** Transfer: the entity's other bank account (the one at the other end) */
  counterAccountId?: string;
  reference?: string;
}

const MAX_ITEMS = 500;

/**
 * Owner contributions and drawings made through the bank account. They are not income or
 * expenses, so each one is a plain two-line journal against an Equity account:
 *   contribution: Dr bank / Cr equity     drawing: Dr equity / Cr bank
 * Idempotent: a row's journal id comes from the import id and the row key, so a retry never
 * posts a row twice.
 */
@Injectable()
export class OwnerEntriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  async bulkImport(
    body: { importId?: string; bankAccountId?: string; items?: OwnerEntryItem[] },
    entityId: string,
    groupId: string,
  ) {
    const items = body?.items;
    if (!Array.isArray(items) || items.length === 0) throw new BadRequestException('No items provided');
    if (items.length > MAX_ITEMS) throw new BadRequestException(`At most ${MAX_ITEMS} rows per import`);
    if (!body.importId) throw new BadRequestException('importId is required');

    const bank = await this.prisma.account.findFirst({
      where: { id: body.bankAccountId, entityId },
      select: { id: true },
    });
    if (!bank) throw new BadRequestException('Bank account not found for this entity');

    const wanted = [...new Set(items.map((i) => i?.equityAccountId).filter((x): x is string => !!x))];
    const equityIds = new Set(
      wanted.length
        ? (
            await this.prisma.account.findMany({
              where: { id: { in: wanted }, entityId, subCategory: { category: { type: { name: 'Equity' } } } },
              select: { id: true },
            })
          ).map((a) => a.id)
        : [],
    );

    const wantedBanks = [...new Set(items.map((i) => i?.counterAccountId).filter((x): x is string => !!x))];
    const bankIds = new Set(
      wantedBanks.length
        ? (
            await this.prisma.bankAccount.findMany({
              where: { entityId, linkedAccountId: { in: wantedBanks } },
              select: { linkedAccountId: true },
            })
          ).map((b) => b.linkedAccountId)
        : [],
    );

    const errors: BulkRowError[] = [];
    const rows: { id: string; key: string; item: OwnerEntryItem; date: Date; amount: number }[] = [];
    const seen = new Set<string>();
    items.forEach((item, index) => {
      const key = rowKeyOf(item ?? {}, index);
      const fail = (message: string) => errors.push({ row: key, message });
      if (!item) return fail('Empty row');
      if (seen.has(key)) return fail('Duplicate row key in this request');
      seen.add(key);
      const date = parseImportDate(item.date);
      if (!date) return fail(`Invalid date "${item.date ?? ''}" - use YYYY-MM-DD`);
      const amount = round2(Number(item.amount));
      if (!Number.isFinite(amount) || amount <= 0) return fail('Amount must be greater than zero');
      if (!item.description || !String(item.description).trim()) return fail('Description is required');
      if (item.kind !== 'contribution' && item.kind !== 'drawing' && item.kind !== 'transfer') {
        return fail('Choose owner contribution, owner drawing or bank transfer');
      }
      if (item.kind === 'transfer') {
        if (item.direction !== 'in' && item.direction !== 'out') return fail('A bank transfer needs a direction (money in or out)');
        if (!item.counterAccountId || item.counterAccountId === bank.id || !bankIds.has(item.counterAccountId)) {
          return fail('Choose the other bank account of this entity for the transfer');
        }
      } else if (!item.equityAccountId || !equityIds.has(item.equityAccountId)) {
        return fail('Choose an equity account of this entity');
      }
      rows.push({ id: importRowId('bown', body.importId as string, key), key, item, date, amount });
    });

    const existing = new Set(
      rows.length
        ? (await this.prisma.journal.findMany({ where: { id: { in: rows.map((r) => r.id) } }, select: { id: true } })).map(
            (j) => j.id,
          )
        : [],
    );

    // A transfer between two of the entity's banks shows up on BOTH statements. If it is already
    // booked (from the other bank's statement) it must not be posted a second time.
    const transferRows = rows.filter((r) => r.item.kind === 'transfer' && !existing.has(r.id));
    const bookedTransfers = new Map<string, number>();
    if (transferRows.length) {
      const dates = transferRows.map((r) => r.date.getTime());
      const prior = await this.prisma.journal.findMany({
        where: {
          entityId,
          status: 'Active',
          reference: { startsWith: 'TRF' },
          date: { gte: new Date(Math.min(...dates) - 86400000), lte: new Date(Math.max(...dates) + 86400000) },
        },
        select: { date: true, lines: true },
      });
      for (const j of prior) {
        const ls = (j.lines as any[]) ?? [];
        const dr = ls.find((l) => l.debit > 0)?.accountId;
        const cr = ls.find((l) => l.credit > 0)?.accountId;
        const amt = round2(ls.reduce((s, l) => s + (l.debit || 0), 0));
        const sig = `${j.date.toISOString().slice(0, 10)}|${amt}|${dr}|${cr}`;
        bookedTransfers.set(sig, (bookedTransfers.get(sig) ?? 0) + 1);
      }
    }

    const importedKeys: string[] = [];
    const alreadyBooked: string[] = [];
    let imported = 0;
    let alreadyImported = 0;
    for (const r of rows) {
      if (existing.has(r.id)) {
        alreadyImported++;
        importedKeys.push(r.key);
        continue;
      }
      const text = String(r.item.description).trim().slice(0, 300);
      const kind = r.item.kind;
      const isContribution = kind === 'contribution';
      let debitId: string;
      let creditId: string;
      if (kind === 'transfer') {
        const out = r.item.direction === 'out';
        debitId = out ? (r.item.counterAccountId as string) : bank.id;
        creditId = out ? bank.id : (r.item.counterAccountId as string);
        const sig = `${r.date.toISOString().slice(0, 10)}|${r.amount}|${debitId}|${creditId}`;
        const left = bookedTransfers.get(sig) ?? 0;
        if (left > 0) {
          bookedTransfers.set(sig, left - 1);
          alreadyImported++;
          alreadyBooked.push(r.key);
          importedKeys.push(r.key);
          continue;
        }
      } else {
        debitId = isContribution ? bank.id : (r.item.equityAccountId as string);
        creditId = isContribution ? (r.item.equityAccountId as string) : bank.id;
      }
      const lines = [
        { accountId: debitId, description: text, debit: r.amount, credit: 0 },
        { accountId: creditId, description: text, debit: 0, credit: r.amount },
      ];
      const reference = generateJournalReference(kind === 'transfer' ? 'TRF' : isContribution ? 'OWC' : 'OWD');
      const label = kind === 'transfer' ? 'Bank transfer' : isContribution ? 'Owner contribution' : 'Owner drawing';
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.journal.create({
            data: {
              id: r.id,
              description: `${label} - ${text}`,
              date: r.date,
              lines: lines as any,
              reference,
              entityId,
              groupId,
              status: 'Active',
            },
          });
          await postJournalToLedger(tx, { id: r.id, reference, date: r.date, entityId, groupId, lines });
        });
        imported++;
        importedKeys.push(r.key);
      } catch (e) {
        errors.push({ row: r.key, message: e instanceof Error ? e.message : 'Could not post this row' });
      }
    }

    if (imported) await this.cache.invalidateEntityDashboardCache(entityId);
    return {
      importId: body.importId,
      imported,
      alreadyImported,
      failed: errors,
      importedKeys,
      alreadyBooked,
      message: errors.length
        ? `${imported} owner entries posted, ${errors.length} row(s) need fixing`
        : `${imported} owner entries posted`,
    };
  }

  /**
   * Correct a posted entry that was booked the wrong way or to the wrong account: an owner
   * contribution / drawing, or the journal of an expense or an income receipt. The original is
   * reversed (its expense / receipt stops counting) and the right entry posted on the original date,
   * in ONE transaction (both or neither). Nothing is deleted - the original stays as Reversed.
   * `direction` is what the bank really did (in = money arrived), which is what fixes a drawing
   * that was posted as a contribution, or an expense that was really a drawing.
   */
  async correct(
    id: string,
    body: { direction?: 'in' | 'out'; kind?: CorrectKind; accountId?: string; reason?: string },
    entityId: string,
    groupId: string,
  ) {
    const reason = body?.reason?.trim();
    if (!reason) throw new BadRequestException('Give a reason for the correction');
    const { direction, kind, accountId } = body ?? {};
    if (direction !== 'in' && direction !== 'out') throw new BadRequestException('Say whether money came in or went out');
    if (!kind || !CORRECT_KINDS.includes(kind)) throw new BadRequestException('Choose the correct type');
    const wrongWay: Partial<Record<CorrectKind, 'in' | 'out'>> = {
      contribution: 'in',
      income: 'in',
      drawing: 'out',
      expense: 'out',
    };
    if (wrongWay[kind] && wrongWay[kind] !== direction) {
      throw new BadRequestException(
        wrongWay[kind] === 'in' ? `${KIND_LABEL[kind]} is money coming in` : `${KIND_LABEL[kind]} is money going out`,
      );
    }

    const original = await this.prisma.journal.findFirst({ where: { id, entityId } });
    if (!original) throw new BadRequestException('Journal not found');
    if (original.status !== 'Active' || original.reversalOfId) {
      throw new BadRequestException('Only a posted, not yet reversed entry can be corrected');
    }
    const source = (['OWC', 'OWD', 'EXP', 'RCT'] as const).find((p) => original.reference.startsWith(p));
    if (!source) {
      throw new BadRequestException('Only owner entries, expenses and income receipts can be corrected here. Use Reverse for other entries.');
    }
    const oldLines = (original.lines as any[]) ?? [];
    if (oldLines.length !== 2) {
      throw new BadRequestException('This entry has more than two lines (tax, discount or stock). Reverse it and post the right entry instead.');
    }
    if (!accountId) throw new BadRequestException(`Choose ${ACCOUNT_PROMPT[kind]}`);

    // The bank leg: the leg on a bank account; otherwise by how this kind of entry is built
    // (contribution / receipt debit the bank, drawing / expense credit it)
    const banks = new Set(
      (
        await this.prisma.bankAccount.findMany({
          where: { entityId, linkedAccountId: { in: oldLines.map((l) => l.accountId) } },
          select: { linkedAccountId: true },
        })
      ).map((b) => b.linkedAccountId),
    );
    const onBank = oldLines.filter((l) => banks.has(l.accountId));
    const debitsBank = source === 'OWC' || source === 'RCT';
    const bankLeg = onBank.length === 1 ? onBank[0] : oldLines.find((l) => (debitsBank ? l.debit > 0 : l.credit > 0));
    if (!bankLeg) throw new BadRequestException('Could not tell which line is the bank');
    const amount = round2(bankLeg.debit || bankLeg.credit);
    const bankId: string = bankLeg.accountId;

    const typeNeeded: Partial<Record<CorrectKind, string>> = { contribution: 'Equity', drawing: 'Equity', expense: 'Expenses', income: 'Revenue' };
    if (kind === 'transfer') {
      const ok = accountId !== bankId && (await this.prisma.bankAccount.findFirst({ where: { entityId, linkedAccountId: accountId }, select: { id: true } }));
      if (!ok) throw new BadRequestException('Choose the other bank account of this entity');
    } else {
      const ok = await this.prisma.account.findFirst({
        where: { id: accountId, entityId, subCategory: { category: { type: { name: typeNeeded[kind] as string } } } },
        select: { id: true },
      });
      if (!ok) throw new BadRequestException(`Choose ${ACCOUNT_PROMPT[kind]} of this entity`);
    }

    // What this entry was posted for: the ledger rows tied to it, by journal id or reference
    const posted = await this.prisma.accountTransaction.findMany({
      where: { entityId, OR: [{ relatedEntityId: id, relatedEntityType: 'Journal' }, { reference: original.reference }] },
      select: { relatedEntityType: true, relatedEntityId: true },
    });
    if (!posted.length) throw new BadRequestException('This entry has not been posted to the ledger, so there is nothing to correct');
    if (posted.some((p) => !p.relatedEntityType || !['Journal', 'Expense', 'Receipt'].includes(p.relatedEntityType))) {
      throw new BadRequestException('This entry was created by another module. Reverse it from where it was created.');
    }
    const sourceIds = (type: string) => [...new Set(posted.filter((p) => p.relatedEntityType === type).map((p) => p.relatedEntityId as string))].filter(Boolean);

    const text = (original.description || '').replace(/^(Owner contribution|Owner drawing|Bank transfer) - /, '').replace(/ \(corrected from [A-Z0-9]+\)$/, '').slice(0, 300);
    const label = KIND_LABEL[kind];
    const out = direction === 'out';
    const newLines = [
      { accountId: out ? accountId : bankId, description: text, debit: amount, credit: 0 },
      { accountId: out ? bankId : accountId, description: text, debit: 0, credit: amount },
    ];
    const reversedLines = oldLines.map((l) => ({ ...l, debit: l.credit || 0, credit: l.debit || 0, description: `Reversal: ${l.description || original.description}` }));
    const prefix = { contribution: 'OWC', drawing: 'OWD', transfer: 'TRF', expense: 'EXP', income: 'RCT' }[kind];
    const newRef = generateJournalReference(kind === 'expense' || kind === 'income' ? 'COR' : prefix);
    const revRef = generateJournalReference('REV');

    const result = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.journal.updateMany({
        where: { id, entityId, status: 'Active' },
        data: { status: 'Reversed', reversedAt: new Date(), reversalReason: reason },
      });
      if (claimed.count !== 1) throw new BadRequestException('This entry has already been reversed or corrected');
      // The source record stays for the audit trail but stops counting
      const expenseIds = sourceIds('Expense');
      if (expenseIds.length) {
        await tx.expenses.updateMany({ where: { id: { in: expenseIds }, entityId }, data: { status: 'reversed', reversedAt: new Date(), reversalReason: reason } });
      }
      const receiptIds = sourceIds('Receipt');
      if (receiptIds.length) {
        await tx.receipt.updateMany({ where: { id: { in: receiptIds }, entityId }, data: { status: 'Void' } });
      }
      const reversal = await tx.journal.create({
        data: {
          description: `Reversal of ${original.reference} — ${reason}`,
          date: original.date,
          lines: reversedLines as any,
          reference: revRef,
          entityId,
          groupId,
          status: 'Active',
          reversalOfId: id,
        },
      });
      await postJournalToLedger(tx, { id: reversal.id, reference: revRef, date: original.date, entityId, groupId, lines: reversedLines });
      const corrected = await tx.journal.create({
        data: {
          description: `${label} - ${text} (corrected from ${original.reference})`,
          date: original.date,
          lines: newLines as any,
          reference: newRef,
          entityId,
          groupId,
          status: 'Active',
        },
      });
      await postJournalToLedger(tx, { id: corrected.id, reference: newRef, date: original.date, entityId, groupId, lines: newLines });
      return { reversal: reversal.reference, corrected: corrected.reference, correctedId: corrected.id };
    });
    await this.cache.invalidateEntityDashboardCache(entityId);
    return result;
  }
}
