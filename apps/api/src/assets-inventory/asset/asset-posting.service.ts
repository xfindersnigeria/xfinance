import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '@/prisma/prisma.service';
import { generateJournalReference } from '@/auth/utils/helper';
import { postJournalToLedger } from '@/accounts/ledger/ledger-post.util';
import { monthIndex, fromMonthIndex, monthlyCharge } from './depreciation.util';
import { getEntityFiscalYear } from './asset-fiscal-year';

/** Default per-entity accounts the monthly depreciation journal posts to */
const DEPRECIATION_EXPENSE_CODE = '5260-01';
const ACCUMULATED_DEPRECIATION_CODE = '1250-01';

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

export interface DepreciationLine {
  assetId: string;
  name: string;
  amount: number;
}

/**
 * Posts fixed-asset movements to the general ledger:
 *  - the purchase of an asset  (Dr the category's asset account / Cr the account
 *    the user picks, e.g. the bank account it was paid from);
 *  - one depreciation journal per entity per month
 *    (Dr Depreciation Expense 5260 / Cr Accumulated Depreciation 1250).
 *
 * Everything posts synchronously inside one database transaction through the
 * shared ledger helper, so a journal can never exist half-posted, and a month
 * can only ever be posted once (unique AssetDepreciationRun key).
 */
@Injectable()
export class AssetPostingService {
  private readonly logger = new Logger(AssetPostingService.name);

  constructor(private readonly prisma: PrismaService) {}

  // ── Asset purchase ────────────────────────────────────────────────────────

  /**
   * Post an asset's purchase: Dr the category's asset account, Cr `creditAccountId`.
   * Runs inside the caller's transaction.
   */
  async postPurchase(
    tx: any,
    asset: { id: string; name: string; serialNumber: string; purchaseCost: number; purchaseDate: Date; categoryId: string | null },
    creditAccountId: string,
    entityId: string,
    groupId: string,
  ): Promise<{ journalId: string; reference: string }> {
    if (!asset.categoryId) {
      throw new BadRequestException('Give the asset a category before posting it to the ledger');
    }
    const category = await tx.assetCategory.findFirst({
      where: { id: asset.categoryId, entityId },
    });
    const costAccount = category?.costAccountId
      ? await tx.account.findFirst({ where: { id: category.costAccountId, entityId } })
      : null;
    if (!costAccount) {
      throw new BadRequestException(
        `Set an asset account for the category "${category?.name}" (Fixed Assets → Asset Categories) before posting`,
      );
    }
    if (creditAccountId === costAccount.id) {
      throw new BadRequestException('The payment account must differ from the asset account');
    }
    const creditAccount = await tx.account.findFirst({ where: { id: creditAccountId, entityId } });
    if (!creditAccount) throw new BadRequestException('Payment account not found');
    if (asset.purchaseCost <= 0) {
      throw new BadRequestException('An asset with no cost has nothing to post');
    }

    const lines = [
      { accountId: costAccount.id, description: `Purchase of ${asset.name}`, debit: asset.purchaseCost, credit: 0 },
      { accountId: creditAccount.id, description: `Purchase of ${asset.name}`, debit: 0, credit: asset.purchaseCost },
    ];
    const journal = await tx.journal.create({
      data: {
        description: `Asset purchase - ${asset.name} (${asset.serialNumber})`,
        date: asset.purchaseDate,
        reference: generateJournalReference('AST'),
        lines: lines as any,
        status: 'Active',
        entityId,
        groupId,
      },
    });
    await postJournalToLedger(tx, {
      id: journal.id,
      reference: journal.reference,
      date: journal.date,
      entityId,
      groupId,
      lines,
    });
    await tx.asset.update({
      where: { id: asset.id },
      data: { journalId: journal.id, postedAt: new Date() },
    });
    return { journalId: journal.id, reference: journal.reference };
  }

  /** Post an existing, not-yet-posted asset (the "Post to ledger" row action). */
  async postExistingAsset(id: string, creditAccountId: string, entityId: string, groupId: string) {
    const asset = await this.prisma.asset.findFirst({ where: { id, entityId } });
    if (!asset) throw new BadRequestException('Asset not found');
    if (asset.journalId) throw new BadRequestException('This asset has already been posted to the ledger');
    return this.prisma.$transaction((tx) =>
      this.postPurchase(tx, asset, creditAccountId, entityId, groupId),
    );
  }

  // ── Monthly depreciation ─────────────────────────────────────────────────

  /** The charge each asset takes in absolute month `idx` (assets with a category rate only). */
  private async computeMonth(entityId: string, idx: number, yearEnd: { month: number; day: number }) {
    const { year, month } = fromMonthIndex(idx);
    const monthEnd = new Date(Date.UTC(year, month, 0));
    const assets = await this.prisma.asset.findMany({
      where: { entityId, categoryId: { not: null }, purchaseDate: { lte: monthEnd } },
      select: {
        id: true,
        name: true,
        purchaseCost: true,
        purchaseDate: true,
        openingAccumulatedDepreciation: true,
        openingAccumAsOf: true,
        category: { select: { depreciationRate: true } },
      },
    });
    const lines: DepreciationLine[] = [];
    for (const a of assets) {
      const amount = monthlyCharge(
        { ...a, ratePercent: a.category?.depreciationRate ?? null },
        idx,
        yearEnd,
      );
      if (amount > 0) lines.push({ assetId: a.id, name: a.name, amount });
    }
    return { lines, total: lines.reduce((s, l) => s + l.amount, 0), monthEnd };
  }

  /** Auto-post switch, posted months, and closed months of this fiscal year still to post. */
  async getOverview(entityId: string) {
    const [entity, runs, fy] = await Promise.all([
      this.prisma.entity.findUnique({ where: { id: entityId }, select: { autoPostDepreciation: true } }),
      this.prisma.assetDepreciationRun.findMany({
        where: { entityId },
        orderBy: [{ periodYear: 'desc' }, { periodMonth: 'desc' }],
        take: 36,
      }),
      getEntityFiscalYear(this.prisma, entityId),
    ]);

    const journalIds = runs.map((r) => r.journalId).filter(Boolean) as string[];
    const journals = journalIds.length
      ? await this.prisma.journal.findMany({
          where: { id: { in: journalIds } },
          select: { id: true, reference: true },
        })
      : [];
    const refById = new Map(journals.map((j) => [j.id, j.reference]));

    // Closed months of the current fiscal year with no run yet
    const currentIdx = monthIndex(fy.asOf);
    const done = new Set(runs.map((r) => r.periodYear * 12 + r.periodMonth - 1));
    const pending: Array<{ year: number; month: number; label: string; amount: number }> = [];
    for (let idx = monthIndex(fy.start); idx < currentIdx; idx++) {
      if (done.has(idx)) continue;
      const { total } = await this.computeMonth(entityId, idx, fy.yearEnd);
      if (total > 0) {
        const { year, month } = fromMonthIndex(idx);
        pending.push({ year, month, label: `${MONTH_NAMES[month - 1]} ${year}`, amount: total });
      }
    }

    return {
      autoPost: entity?.autoPostDepreciation ?? false,
      runs: runs.map((r) => ({
        id: r.id,
        year: r.periodYear,
        month: r.periodMonth,
        label: `${MONTH_NAMES[r.periodMonth - 1]} ${r.periodYear}`,
        amount: r.amount,
        source: r.source,
        journalReference: r.journalId ? refById.get(r.journalId) ?? null : null,
        postedAt: r.createdAt,
      })),
      pending,
    };
  }

  async setAutoPost(entityId: string, autoPost: boolean) {
    await this.prisma.entity.update({
      where: { id: entityId },
      data: { autoPostDepreciation: autoPost },
    });
    return { autoPost };
  }

  /**
   * The exact default code first, then the same account by name, then any account
   * in the same code family (e.g. 5260-02 when 5260-01 was renamed or removed).
   */
  private async findAccount(entityId: string, code: string, name: string) {
    const exact = await this.prisma.account.findFirst({ where: { entityId, code } });
    if (exact) return exact;
    const byName = await this.prisma.account.findFirst({
      where: { entityId, name: { equals: name, mode: 'insensitive' } },
    });
    if (byName) return byName;
    return this.prisma.account.findFirst({
      where: { entityId, code: { startsWith: code.split('-')[0] } },
      orderBy: { code: 'asc' },
    });
  }

  /**
   * Post one closed month's depreciation. Only months that have fully ended can
   * be posted (an asset bought later in the month still takes that whole month).
   * Safe to call twice: the unique (entity, year, month) run row makes a repeat fail
   * cleanly instead of posting again.
   */
  async runMonth(
    entityId: string,
    groupId: string,
    year: number,
    month: number,
    source: 'manual' | 'scheduled' = 'manual',
  ) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
      throw new BadRequestException('A valid year and month are required');
    }
    const idx = year * 12 + month - 1;
    const fy = await getEntityFiscalYear(this.prisma, entityId);
    if (idx >= monthIndex(fy.asOf)) {
      throw new BadRequestException(
        'Depreciation can only be posted for a month that has ended',
      );
    }

    const { lines, total, monthEnd } = await this.computeMonth(entityId, idx, fy.yearEnd);
    if (total <= 0) {
      throw new BadRequestException(
        `There is no depreciation to post for ${MONTH_NAMES[month - 1]} ${year}`,
      );
    }

    const [expense, accumulated] = await Promise.all([
      this.findAccount(entityId, DEPRECIATION_EXPENSE_CODE, 'Depreciation Expense'),
      this.findAccount(entityId, ACCUMULATED_DEPRECIATION_CODE, 'Accumulated Depreciation'),
    ]);
    if (!expense || !accumulated) {
      throw new BadRequestException(
        `This entity needs a Depreciation Expense account (code ${DEPRECIATION_EXPENSE_CODE.split('-')[0]}) and an Accumulated Depreciation account (code ${ACCUMULATED_DEPRECIATION_CODE.split('-')[0]}) before depreciation can be posted. Add the missing one in the Chart of Accounts.`,
      );
    }

    const description = `Depreciation - ${MONTH_NAMES[month - 1]} ${year}`;
    const journalLines = [
      { accountId: expense.id, description, debit: total, credit: 0 },
      { accountId: accumulated.id, description, debit: 0, credit: total },
    ];

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Claim the month first: a concurrent or repeated run hits the unique key
        const run = await tx.assetDepreciationRun.create({
          data: {
            entityId,
            groupId,
            periodYear: year,
            periodMonth: month,
            amount: total,
            breakdown: lines as any,
            source,
          },
        });
        const journal = await tx.journal.create({
          data: {
            description,
            date: monthEnd,
            reference: generateJournalReference('DEP'),
            lines: journalLines as any,
            status: 'Active',
            entityId,
            groupId,
          },
        });
        await postJournalToLedger(tx, {
          id: journal.id,
          reference: journal.reference,
          date: journal.date,
          entityId,
          groupId,
          lines: journalLines,
        });
        await tx.assetDepreciationRun.update({
          where: { id: run.id },
          data: { journalId: journal.id },
        });
        return { year, month, amount: total, assets: lines.length, journalReference: journal.reference };
      });
    } catch (e) {
      if ((e as any)?.code === 'P2002') {
        throw new ConflictException(
          `Depreciation for ${MONTH_NAMES[month - 1]} ${year} has already been posted`,
        );
      }
      throw e;
    }
  }

  // ── Scheduler ─────────────────────────────────────────────────────────────

  /**
   * 03:00 on the 1st of every month: post the month that just ended for every
   * entity that has switched on auto-posting. Months already posted are skipped
   * by the unique run key, so a second API replica or a restart cannot double-post.
   *
   * Registered in AssetModule only - registering this provider in several modules
   * would schedule the job once per registration.
   */
  @Cron('0 3 1 * *')
  async postPreviousMonthForAllEntities() {
    const now = new Date();
    const prevIdx = monthIndex(now) - 1;
    const { year, month } = fromMonthIndex(prevIdx);

    const entities = await this.prisma.entity.findMany({
      where: { autoPostDepreciation: true, deletedAt: null },
      select: { id: true, groupId: true, name: true },
    });
    for (const entity of entities) {
      try {
        const r = await this.runMonth(entity.id, entity.groupId, year, month, 'scheduled');
        this.logger.log(`Posted ${year}-${month} depreciation for ${entity.name}: ${r.amount}`);
      } catch (e) {
        // Nothing to post, or already posted: expected. Anything else is worth a warning.
        this.logger.warn(
          `Depreciation ${year}-${month} not posted for ${entity.name}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }
}
