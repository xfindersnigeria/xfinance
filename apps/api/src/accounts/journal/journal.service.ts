import {
  BadRequestException,
  Injectable,
  NotFoundException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { CreateJournalDto, UpdateJournalDto } from './dto/journal.dto';
import { generateJournalReference } from '@/auth/utils/helper';
import { PrismaService } from '@/prisma/prisma.service';
import { BullmqService } from '@/bullmq/bullmq.service';
import { CacheService } from '@/cache/cache.service';
import { Journal } from 'prisma/generated/client';

@Injectable()
export class JournalService {
  constructor(
    private prisma: PrismaService,
    private bullmqService: BullmqService,
    private cacheService: CacheService,
  ) {}

  async create(dto: any): Promise<Journal> {
    try {
      // Validate entity exists
      // const entity = await this.prisma.entity.findUnique({
      //   where: { id: dto.entityId },
      //   select: { id: true, groupId: true },
      // });

      // if (!entity) {
      //   throw new BadRequestException('Entity not found');
      // }

      // Calculate totals
      const totalDebit = dto.lines.reduce(
        (sum, line) => sum + (line.debit || 0),
        0,
      );
      const totalCredit = dto.lines.reduce(
        (sum, line) => sum + (line.credit || 0),
        0,
      );

      // Validate journal balances
      if (Math.abs(totalDebit - totalCredit) > 0.001) {
        throw new BadRequestException('Journal is not balanced: debit ≠ credit');
      }

      // Resolve and validate all accounts
      const accountIds = [...new Set<string>(dto.lines.map((line) => line.accountId))];
      const accounts = await this.prisma.account.findMany({
        where: {
          id: { in: accountIds },
          entityId: dto.entityId,
        },
        include: {
          subCategory: {
            include: {
              category: {
                include: {
                  type: true,
                },
              },
            },
          },
        },
      });

      // Check if all accounts were found
      if (accounts.length !== accountIds.length) {
        const foundIds = accounts.map((a) => a.id);
        const missingIds = accountIds.filter((id) => !foundIds.includes(id));
        throw new BadRequestException(
          `Accounts not found: ${missingIds.join(', ')}`,
        );
      }

      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));

      // Generate reference
      const reference = generateJournalReference();

      // Create journal record (save with all line data)
      const journal = await this.prisma.journal.create({
        data: {
          description: dto.description || `Journal Entry - ${reference}`,
          date: new Date(dto.date),
          lines: dto.lines as any, // Store lines with per-line descriptions
          reference,
          entityId: dto.entityId,
          groupId: dto.groupId,
          status: dto.status || 'Active', // Draft or Active (default)
        },
      });

      // Only queue posting if status is Active (not Draft)
      if (journal.status === 'Active') {
        // Queue journal posting to BullMQ (async account balance updates)
        await this.bullmqService.addJob('post-manual-journal', {
          journalId: journal.id,
          entityId: dto.entityId,
          groupId: dto.groupId,
          lines: dto.lines,
          accountMap: Array.from(accountMap.entries()).map(([id, acc]) => ({
            id,
            account: acc,
          })),
        });
      }

      await this.cacheService.invalidateEntityDashboardCache(dto.entityId);

      return journal;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new HttpException(
        `Failed to create journal: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Activate a draft journal - transitions from Draft to Active
   * This triggers the journal posting to account balances
   */
  async activateDraftJournal(
    journalId: string,
    entityId: string,
    groupId: string,
  ): Promise<Journal> {
    try {
      // Get the journal
      const journal = await this.findOne(journalId, entityId);

      // Check if already active
      if (journal.status !== 'Draft') {
        throw new BadRequestException(
          `Only Draft journals can be activated. Current status: ${journal.status}`,
        );
      }

      // Get lines from the journal
      const lines = journal.lines as any[];

      // Resolve and validate all accounts
      const accountIds = [...new Set<string>(lines.map((line) => line.accountId))];
      const accounts = await this.prisma.account.findMany({
        where: {
          id: { in: accountIds },
          entityId,
        },
        include: {
          subCategory: {
            include: {
              category: {
                include: {
                  type: true,
                },
              },
            },
          },
        },
      });

      // Check if all accounts still exist
      if (accounts.length !== accountIds.length) {
        const foundIds = accounts.map((a) => a.id);
        const missingIds = accountIds.filter((id) => !foundIds.includes(id));
        throw new BadRequestException(
          `Accounts not found: ${missingIds.join(', ')}`,
        );
      }

      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));

      // Update journal status to Active
      const updatedJournal = await this.prisma.journal.update({
        where: { id: journalId },
        data: { status: 'Active' },
      });

      // Queue journal posting to BullMQ
      await this.bullmqService.addJob('post-manual-journal', {
        journalId,
        entityId,
        groupId,
        lines: lines,
        accountMap: Array.from(accountMap.entries()).map(([id, acc]) => ({
          id,
          account: acc,
        })),
      });

      await this.cacheService.invalidateEntityDashboardCache(entityId);

      return updatedJournal;
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new HttpException(
        `Failed to activate journal: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async findAll(entityId: string): Promise<Journal[]> {
    return this.prisma.journal.findMany({
      where: { entityId },
      orderBy: { date: 'desc' },
    });
  }

  async findOne(id: string, entityId: string): Promise<Journal> {
    const journal = await this.prisma.journal.findFirst({
      where: {
        id,
        entityId,
      },
    });

    if (!journal) {
      throw new NotFoundException(`Journal with ID ${id} not found`);
    }

    return journal;
  }

  async update(
    id: string,
    dto: UpdateJournalDto,
    entityId: string,
  ): Promise<Journal> {
    const journal = await this.findOne(id, entityId); // check existence

    // A posted journal has already moved account balances. Editing it would leave
    // the ledger out of step with the journal, so only drafts can be edited.
    if (journal.status !== 'Draft') {
      throw new BadRequestException(
        `Only Draft journals can be edited. This journal is ${journal.status}; reverse it and post a corrected entry instead.`,
      );
    }

    if (dto.lines) {
      const totalDebit = dto.lines.reduce((s, l) => s + (l.debit || 0), 0);
      const totalCredit = dto.lines.reduce((s, l) => s + (l.credit || 0), 0);
      if (Math.abs(totalDebit - totalCredit) > 0.001) {
        throw new BadRequestException('Journal is not balanced: debit ≠ credit');
      }
      const accountIds = [...new Set(dto.lines.map((l) => l.accountId))];
      const found = await this.prisma.account.count({
        where: { id: { in: accountIds }, entityId },
      });
      if (found !== accountIds.length) {
        throw new BadRequestException('One or more accounts were not found');
      }
    }

    return this.prisma.journal.update({
      where: { id },
      data: {
        description: dto.description,
        date: dto.date ? new Date(dto.date) : journal.date,
        lines: dto.lines ? (dto.lines as any) : journal.lines,
      },
    });
  }

  async remove(id: string, entityId: string): Promise<void> {
    const journal = await this.findOne(id, entityId);
    if (journal.status !== 'Draft') {
      throw new BadRequestException(
        `Only Draft journals can be deleted. This journal is ${journal.status}; reverse it instead.`,
      );
    }
    await this.prisma.journal.delete({ where: { id } });
  }

  /**
   * One journal with each leg resolved to its account (code, name) and the
   * debit/credit totals, for the journal detail view.
   */
  async findOneDetailed(id: string, entityId: string) {
    const journal = await this.findOne(id, entityId);
    const lines = (journal.lines as any[]) || [];
    const accounts = await this.prisma.account.findMany({
      where: { id: { in: lines.map((l) => l.accountId) }, entityId },
      select: { id: true, code: true, name: true },
    });
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const detailed = lines.map((l) => ({
      ...l,
      accountCode: byId.get(l.accountId)?.code ?? null,
      accountName: byId.get(l.accountId)?.name ?? 'Unknown account',
    }));

    // Link to the other side of a reversal, so the UI can show "Reversed by ..."
    const reversal = await this.prisma.journal.findUnique({
      where: { reversalOfId: id },
      select: { id: true, reference: true },
    });
    const original = journal.reversalOfId
      ? await this.prisma.journal.findUnique({
          where: { id: journal.reversalOfId },
          select: { id: true, reference: true },
        })
      : null;

    return {
      ...journal,
      lines: detailed,
      totalDebit: detailed.reduce((s, l) => s + (l.debit || 0), 0),
      totalCredit: detailed.reduce((s, l) => s + (l.credit || 0), 0),
      reversedBy: reversal,
      reversalOf: original,
    };
  }

  /**
   * Reverse a posted manual journal. Never edits the original's lines: it marks
   * the original Reversed and posts a new journal with every debit/credit
   * swapped, so the ledger keeps a full audit trail and balances net to zero.
   */
  async reverse(
    id: string,
    entityId: string,
    groupId: string,
    opts: { reason?: string; date?: string } = {},
  ): Promise<Journal> {
    const original = await this.findOne(id, entityId);

    if (original.status === 'Reversed') {
      throw new BadRequestException('This journal has already been reversed');
    }
    if (original.status !== 'Active') {
      throw new BadRequestException(
        'Only posted journals can be reversed. Delete a draft instead.',
      );
    }
    if (original.reversalOfId) {
      throw new BadRequestException(
        'A reversal entry cannot itself be reversed. Post a new journal instead.',
      );
    }

    // Manual journals, and the ledger entries of expenses and income receipts
    // (e.g. "posted to the wrong account"), can be reversed here. Opening balances,
    // invoices, bills, payments and payroll must be corrected where they were
    // created, or their source record would be left out of step with the ledger.
    const posted = await this.prisma.accountTransaction.findMany({
      where: {
        entityId,
        OR: [
          { relatedEntityId: id, relatedEntityType: 'Journal' },
          { reference: original.reference },
        ],
      },
      select: { relatedEntityType: true, relatedEntityId: true },
    });
    if (posted.length === 0) {
      throw new BadRequestException(
        'This journal has not been posted to the ledger yet, so there is nothing to reverse.',
      );
    }
    const REVERSIBLE_SOURCES = ['Journal', 'Expense', 'Receipt'];
    const blocked = posted.find(
      (p) => !p.relatedEntityType || !REVERSIBLE_SOURCES.includes(p.relatedEntityType),
    );
    if (blocked) {
      throw new BadRequestException(
        `This entry was created by ${blocked.relatedEntityType ?? 'another module'} (opening balance, invoice, bill, payment or payroll). Reverse it from where it was created.`,
      );
    }

    // A monthly depreciation journal is tied to its depreciation run; reversing it
    // here would leave the run claiming a month that is no longer posted.
    const depreciationRun = await this.prisma.assetDepreciationRun.findFirst({
      where: { journalId: id },
      select: { id: true },
    });
    if (depreciationRun) {
      throw new BadRequestException(
        'This journal was created by a depreciation run and cannot be reversed here. Post an adjusting journal instead.',
      );
    }

    const lines = (original.lines as any[]) || [];
    const reversedLines = lines.map((l) => ({
      ...l,
      debit: l.credit || 0,
      credit: l.debit || 0,
      description: `Reversal: ${l.description || original.description}`,
    }));

    const accounts = await this.prisma.account.findMany({
      where: { id: { in: lines.map((l) => l.accountId) }, entityId },
      include: {
        subCategory: { include: { category: { include: { type: true } } } },
      },
    });

    const reason = opts.reason?.trim() || undefined;
    const reference = generateJournalReference('REV');

    const reversal = await this.prisma.$transaction(async (tx) => {
      // Claim the original atomically so two concurrent reversals can't both win
      const claimed = await tx.journal.updateMany({
        where: { id, entityId, status: 'Active' },
        data: {
          status: 'Reversed',
          reversedAt: new Date(),
          reversalReason: reason ?? null,
        },
      });
      if (claimed.count !== 1) {
        throw new BadRequestException('This journal has already been reversed');
      }
      // Reversing an asset's purchase journal un-posts that asset, so it can be
      // posted again (correctly) or deleted
      await tx.asset.updateMany({
        where: { journalId: id, entityId },
        data: { journalId: null, postedAt: null },
      });
      // The source record stays for the audit trail but stops counting: an expense is
      // marked Reversed, an income receipt Void
      const sourceIds = (type: string) =>
        [...new Set(posted.filter((p) => p.relatedEntityType === type).map((p) => p.relatedEntityId as string))].filter(Boolean);
      const expenseIds = sourceIds('Expense');
      if (expenseIds.length) {
        await tx.expenses.updateMany({
          where: { id: { in: expenseIds }, entityId },
          data: { status: 'reversed', reversedAt: new Date(), reversalReason: reason ?? null },
        });
      }
      const receiptIds = sourceIds('Receipt');
      if (receiptIds.length) {
        await tx.receipt.updateMany({
          where: { id: { in: receiptIds }, entityId },
          data: { status: 'Void' },
        });
      }
      return tx.journal.create({
        data: {
          description: `Reversal of ${original.reference}${reason ? ` — ${reason}` : ''}`,
          date: opts.date ? new Date(opts.date) : new Date(),
          lines: reversedLines as any,
          reference,
          entityId,
          groupId,
          status: 'Active',
          reversalOfId: id,
        },
      });
    });

    await this.bullmqService.addJob('post-manual-journal', {
      journalId: reversal.id,
      entityId,
      groupId,
      lines: reversedLines,
      accountMap: accounts.map((acc) => ({ id: acc.id, account: acc })),
    });

    await this.cacheService.invalidateEntityDashboardCache(entityId);
    return reversal;
  }

  // Optional: get journals by reference
  async findByReference(
    reference: string,
    entityId?: string,
  ): Promise<Journal[]> {
    return this.prisma.journal.findMany({
      where: {
        reference,
        ...(entityId && { entityId }),
      },
    });
  }
}
