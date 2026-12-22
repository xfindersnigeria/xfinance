import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import { CacheService } from '@/cache/cache.service';
import { generateJournalReference } from '@/auth/utils/helper';
import { round2 } from '@/lib/money.util';
import { BulkRowError, importRowId, parseImportDate, rowKeyOf } from '@/lib/bulk-import.util';
import { postJournalToLedger } from '../ledger/ledger-post.util';

export type OwnerEntryKind = 'contribution' | 'drawing';

export interface OwnerEntryItem {
  key?: string;
  date: string;
  description: string;
  amount: number;
  kind: OwnerEntryKind;
  equityAccountId: string;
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
      if (item.kind !== 'contribution' && item.kind !== 'drawing') return fail('Choose owner contribution or owner drawing');
      if (!item.equityAccountId || !equityIds.has(item.equityAccountId)) {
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

    const importedKeys: string[] = [];
    let imported = 0;
    let alreadyImported = 0;
    for (const r of rows) {
      if (existing.has(r.id)) {
        alreadyImported++;
        importedKeys.push(r.key);
        continue;
      }
      const text = String(r.item.description).trim().slice(0, 300);
      const isContribution = r.item.kind === 'contribution';
      const lines = isContribution
        ? [
            { accountId: bank.id, description: text, debit: r.amount, credit: 0 },
            { accountId: r.item.equityAccountId, description: text, debit: 0, credit: r.amount },
          ]
        : [
            { accountId: r.item.equityAccountId, description: text, debit: r.amount, credit: 0 },
            { accountId: bank.id, description: text, debit: 0, credit: r.amount },
          ];
      const reference = generateJournalReference(isContribution ? 'OWC' : 'OWD');
      try {
        await this.prisma.$transaction(async (tx) => {
          await tx.journal.create({
            data: {
              id: r.id,
              description: `${isContribution ? 'Owner contribution' : 'Owner drawing'} - ${text}`,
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
      message: errors.length
        ? `${imported} owner entries posted, ${errors.length} row(s) need fixing`
        : `${imported} owner entries posted`,
    };
  }
}
