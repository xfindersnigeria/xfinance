import {
  Injectable,
  HttpException,
  HttpStatus,
  UnauthorizedException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '@/prisma/prisma.service';
import {
  CreateOpeningBalanceDto,
  UpdateOpeningBalanceDto,
  ReverseOpeningBalanceDto,
  CorrectOpeningBalanceDto,
  GetOpeningBalanceResponseDto,
  GetOpeningBalancesQueryDto,
  GetOpeningBalancesResponseDto,
} from './dto/opening-balance.dto';
import { generateJournalReference } from '@/auth/utils/helper';
import { CacheService } from '@/cache/cache.service';
import { round2, sameAmount } from '@/lib/money.util';

interface AccountValidationResult {
  valid: boolean;
  error?: string;
  account?: any;
}

const OPEN_BALANCE_INCLUDE = {
  items: true,
  reversalOf: { select: { id: true, date: true, status: true } },
  reversedBy: { select: { id: true, date: true, status: true } },
} as const;

@Injectable()
export class OpeningBalanceService {
  constructor(
    private prisma: PrismaService,
    private cacheService: CacheService,
  ) {}

  /**
   * Create opening balance with validation and synchronous journal posting.
   *
   * Rules:
   * 1. Account balance must be 0
   * 2. No existing (non-reversed) opening balance item for the account
   * 3. Posts to the journal and updates account balances in the same transaction —
   *    the record is created already Finalized, there is no separate async step.
   * 4. All-or-nothing: the whole submission is rejected if any line fails validation.
   */
  async createOpeningBalance(
    entityId: string,
    groupId: string,
    dto: CreateOpeningBalanceDto,
  ): Promise<GetOpeningBalanceResponseDto> {
    try {
      const accountIds = dto.items.map((item) => item.accountId);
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

      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));

      const validationResults = new Map<string, AccountValidationResult>();
      const failedAccounts: Array<{ accountId: string; error: string }> = [];

      for (const item of dto.items) {
        const account = accountMap.get(item.accountId);

        if (!account) {
          const error = `Account ${item.accountId} not found or access denied`;
          validationResults.set(item.accountId, { valid: false, error });
          failedAccounts.push({ accountId: item.accountId, error });
          continue;
        }

        // account.balance is the sole source of truth for eligibility: a fresh
        // account is at 0, and a previously-opened account only returns to 0
        // once its opening balance has been reversed via reverseOpeningBalance().
        // (A separate "does an OpeningBalanceItem already exist" check was removed —
        // it would incorrectly flag the reversal's own offsetting item as a
        // pre-existing opening balance, permanently blocking re-entry after a
        // legitimate reversal even though the balance is correctly back at 0.)
        if (account.balance !== 0) {
          const error = `Cannot set opening balance. Account balance is ${account.balance}. Only accounts with balance 0 are allowed.`;
          validationResults.set(item.accountId, { valid: false, error });
          failedAccounts.push({ accountId: item.accountId, error });
          continue;
        }

        validationResults.set(item.accountId, { valid: true, account });
      }

      if (failedAccounts.length > 0) {
        throw new BadRequestException(
          `Cannot create opening balance. All accounts must pass validation. Failed accounts: ${failedAccounts.map((f) => `${f.accountId}: ${f.error}`).join('; ')}`,
        );
      }

      const result = await this.prisma.$transaction(
        (tx) => this.createInTx(tx, entityId, groupId, dto, accountMap),
        { timeout: 15000 },
      );

      await this.cacheService.invalidateEntityDashboardCache(entityId);

      return this.getOpeningBalance(result.id, entityId);
    } catch (error) {
      if (
        error instanceof UnauthorizedException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new HttpException(
        `Failed to create opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Reverse a Finalized opening balance with an equal-and-opposite posting.
   * This is the only supported way to correct a mistake once posted — the
   * original record and its journal are never edited or deleted, a new
   * offsetting entry is posted and linked back to it instead.
   */
  async reverseOpeningBalance(
    id: string,
    entityId: string,
    groupId: string,
    dto: ReverseOpeningBalanceDto,
  ): Promise<GetOpeningBalanceResponseDto> {
    try {
      const existing = await this.prisma.openingBalance.findFirst({
        where: { id, entityId },
        include: { items: true, reversedBy: { select: { id: true } } },
      });

      if (!existing) {
        throw new HttpException(
          'Opening balance not found',
          HttpStatus.NOT_FOUND,
        );
      }

      if (existing.status !== 'Finalized') {
        throw new BadRequestException(
          `Only a Finalized opening balance can be reversed (current status: ${existing.status}).`,
        );
      }

      if (existing.reversedBy) {
        throw new BadRequestException(
          'This opening balance has already been reversed.',
        );
      }

      if (existing.items.length === 0) {
        throw new BadRequestException(
          'Opening balance has no items to reverse.',
        );
      }

      const accountIds = existing.items.map((item) => item.accountId);
      const accounts = await this.prisma.account.findMany({
        where: { id: { in: accountIds }, entityId },
        include: {
          subCategory: {
            include: { category: { include: { type: true } } },
          },
        },
      });
      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));

      const result = await this.prisma.$transaction(
        (tx) =>
          this.reverseInTx(tx, existing, accountMap, entityId, groupId, dto.reason),
        { timeout: 15000 },
      );

      await this.cacheService.invalidateEntityDashboardCache(entityId);

      return this.getOpeningBalance(result.id, entityId);
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new HttpException(
        `Failed to reverse opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Create + post an opening balance inside an open transaction. Postings are
   * dated on the opening balance's own date, so period reports see them.
   */
  private async createInTx(
    tx: any,
    entityId: string,
    groupId: string,
    dto: CreateOpeningBalanceDto,
    accountMap: Map<string, any>,
  ) {
    let totalDebit = 0;
    let totalCredit = 0;
    for (const item of dto.items) {
      totalDebit = round2(totalDebit + item.debit);
      totalCredit = round2(totalCredit + item.credit);
    }
    const difference = round2(totalCredit - totalDebit);

    const openingBalance = await tx.openingBalance.create({
      data: {
        entityId,
        groupId,
        date: dto.date,
        fiscalYear: dto.fiscalYear || null,
        totalDebit,
        totalCredit,
        difference,
        status: 'Finalized',
        note: dto.note || null,
      },
    });

    const items = await Promise.all(
      dto.items.map((item) =>
        tx.openingBalanceItem.create({
          data: {
            openingBalanceId: openingBalance.id,
            accountId: item.accountId,
            debit: item.debit,
            credit: item.credit,
          },
        }),
      ),
    );

    for (const item of items) {
      await this.postOpeningBalanceLineToJournal(
        tx,
        openingBalance.id,
        item.accountId,
        item.debit,
        item.credit,
        accountMap.get(item.accountId)!,
        entityId,
        groupId,
        `Opening Balance - ${accountMap.get(item.accountId)!.name}`,
        new Date(dto.date),
      );
    }

    return { ...openingBalance, items };
  }

  /**
   * Post the equal-and-opposite of a Finalized opening balance inside an open
   * transaction and mark the original Reversed. The original is claimed with a
   * guarded update first, so two concurrent reversals can never both post.
   */
  private async reverseInTx(
    tx: any,
    existing: any,
    accountMap: Map<string, any>,
    entityId: string,
    groupId: string,
    reason: string,
  ) {
    const claimed = await tx.openingBalance.updateMany({
      where: { id: existing.id, status: 'Finalized' },
      data: { status: 'Reversed' },
    });
    if (claimed.count !== 1) {
      throw new BadRequestException(
        'This opening balance has already been reversed.',
      );
    }

    const reversal = await tx.openingBalance.create({
      data: {
        entityId,
        groupId,
        date: new Date(),
        fiscalYear: existing.fiscalYear,
        totalDebit: existing.totalCredit,
        totalCredit: existing.totalDebit,
        difference: existing.totalDebit - existing.totalCredit,
        status: 'Finalized',
        note: `Reversal of Opening Balance ${existing.id}`,
        reversalReason: reason,
        reversalOfId: existing.id,
      },
    });

    const items = await Promise.all(
      existing.items.map((item: any) =>
        tx.openingBalanceItem.create({
          data: {
            openingBalanceId: reversal.id,
            accountId: item.accountId,
            debit: item.credit,
            credit: item.debit,
          },
        }),
      ),
    );

    for (const item of items as any[]) {
      const account = accountMap.get(item.accountId);
      if (!account) {
        throw new BadRequestException(
          `Account ${item.accountId} not found or access denied`,
        );
      }
      await this.postOpeningBalanceLineToJournal(
        tx,
        reversal.id,
        item.accountId,
        item.debit,
        item.credit,
        account,
        entityId,
        groupId,
        `Reversal of Opening Balance - ${account.name}`,
      );
    }

    return reversal;
  }

  /**
   * Correct a Finalized opening balance: reverse it and post the corrected
   * figures in ONE transaction, so there is never a moment where the books hold
   * neither. If any account has had activity since the opening balance was
   * entered, its balance will not return to 0 after the reversal and the whole
   * correction is rolled back - those accounts need an adjusting journal instead.
   */
  async correctOpeningBalance(
    id: string,
    entityId: string,
    groupId: string,
    dto: CorrectOpeningBalanceDto,
  ): Promise<GetOpeningBalanceResponseDto> {
    try {
      const existing = await this.prisma.openingBalance.findFirst({
        where: { id, entityId },
        include: { items: true, reversedBy: { select: { id: true } } },
      });
      if (!existing) {
        throw new HttpException('Opening balance not found', HttpStatus.NOT_FOUND);
      }
      if (existing.status !== 'Finalized' || existing.reversedBy) {
        throw new BadRequestException(
          'Only a Finalized opening balance that has not been reversed can be corrected.',
        );
      }
      if (existing.items.length === 0) {
        throw new BadRequestException('Opening balance has no items to reverse.');
      }
      if (!dto.items?.length) {
        throw new BadRequestException('At least one opening balance line is required.');
      }

      const accountIds = [
        ...new Set([
          ...existing.items.map((i) => i.accountId),
          ...dto.items.map((i) => i.accountId),
        ]),
      ];
      const accounts = await this.prisma.account.findMany({
        where: { id: { in: accountIds }, entityId },
        include: {
          subCategory: { include: { category: { include: { type: true } } } },
        },
      });
      const accountMap = new Map(accounts.map((acc) => [acc.id, acc]));
      const missing = dto.items.filter((i) => !accountMap.has(i.accountId));
      if (missing.length) {
        throw new BadRequestException(
          `Account ${missing[0].accountId} not found or access denied`,
        );
      }

      const result = await this.prisma.$transaction(
        async (tx) => {
          await this.reverseInTx(tx, existing, accountMap, entityId, groupId, dto.reason);

          // After the reversal an untouched account is back at 0. Anything else
          // means later transactions hit it - roll everything back.
          const fresh = await tx.account.findMany({
            where: { id: { in: dto.items.map((i) => i.accountId) } },
            select: { id: true, name: true, balance: true },
          });
          const active = fresh.filter((a) => a.balance !== 0);
          if (active.length) {
            throw new BadRequestException(
              `Cannot correct this opening balance: ${active
                .map((a) => `${a.name} has had transactions since it was entered (balance after reversal: ${a.balance})`)
                .join('; ')}. Post an adjusting journal for ${active.length > 1 ? 'these accounts' : 'this account'} instead.`,
            );
          }

          return this.createInTx(tx, entityId, groupId, dto, accountMap);
        },
        { timeout: 20000 },
      );

      await this.cacheService.invalidateEntityDashboardCache(entityId);
      return this.getOpeningBalance(result.id, entityId);
    } catch (error) {
      if (error instanceof HttpException || error instanceof BadRequestException) {
        throw error;
      }
      throw new HttpException(
        `Failed to correct opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Post a single opening-balance line to the journal, update the account's
   * cached balance and write the audit-trail AccountTransaction row.
   *
   * This is the ONLY place in the opening-balance module allowed to mutate
   * Account.balance — both creation and reversal route through it, so the
   * cached balance can never drift out of sync with the ledger.
   *
   * Posting rules:
   * - Assets/Expenses: Debit increases balance (normal balance = debit)
   * - Liabilities/Equity/Revenue: Credit increases balance (normal balance = credit)
   * The offsetting entry always goes to "Opening Balance Equity".
   */
  private async postOpeningBalanceLineToJournal(
    tx: any,
    openingBalanceId: string,
    accountId: string,
    debit: number,
    credit: number,
    account: any,
    entityId: string,
    groupId: string,
    lineDescription: string,
    postingDate: Date = new Date(),
  ): Promise<void> {
    const openingBalanceEquityAccount =
      await this.getOpeningBalanceEquityAccount(tx, entityId);

    const lines: any[] = [
      {
        accountId,
        debit,
        credit,
        description: lineDescription,
      },
      {
        accountId: openingBalanceEquityAccount.id,
        debit: credit,
        credit: debit,
        description: `Opening Balance Equity - ${account.name}`,
      },
    ];

    const totalDebits = lines.reduce((sum, line) => sum + line.debit, 0);
    const totalCredits = lines.reduce((sum, line) => sum + line.credit, 0);

    if (!sameAmount(totalDebits, totalCredits)) {
      throw new Error(
        `Opening balance journal unbalanced for account ${accountId}: Debits ${totalDebits} != Credits ${totalCredits}`,
      );
    }

    const journal = await tx.journal.create({
      data: {
        description: `Opening Balance - ${openingBalanceId} posted`,
        date: postingDate,
        reference: generateJournalReference('OB'),
        entityId,
        groupId,
        lines: lines as any,
      },
    });

    for (const line of lines) {
      const accountDetail = await tx.account.findUnique({
        where: { id: line.accountId },
        include: {
          subCategory: { include: { category: { include: { type: true } } } },
        },
      });

      if (!accountDetail) continue;

      const accType = accountDetail.subCategory?.category?.type?.name;
      const balanceChange =
        accType === 'Assets' || accType === 'Expenses'
          ? line.debit - line.credit
          : line.credit - line.debit;

      const { balance: newBalance } = await tx.account.update({
        where: { id: line.accountId },
        data: { balance: { increment: balanceChange } },
        select: { balance: true },
      });

      await tx.accountTransaction.create({
        data: {
          date: postingDate,
          description: `Opening Balance posted - ${line.description}`,
          reference: journal.reference,
          type: 'OPENING_BALANCE',
          status: 'Success',
          accountId: line.accountId,
          debitAmount: line.debit,
          creditAmount: line.credit,
          runningBalance: newBalance,
          entityId,
          groupId,
          relatedEntityId: openingBalanceId,
          relatedEntityType: 'OpeningBalance',
          metadata: {
            journalReference: journal.reference,
            accountCode: accountDetail.code,
            accountName: accountDetail.name,
          },
        },
      });
    }
  }

  /**
   * Get the Opening Balance Equity account (code: 3140-01).
   * Must exist for the entity (created during entity setup via seeder).
   */
  private async getOpeningBalanceEquityAccount(
    tx: any,
    entityId: string,
  ): Promise<any> {
    const account = await tx.account.findFirst({
      where: {
        entityId,
        code: '3140-01',
      },
    });

    if (!account) {
      throw new BadRequestException(
        `Opening Balance Equity account (code: 3140-01) not found for entity. ` +
          `Please ensure the account has been created in Chart of Accounts during entity setup.`,
      );
    }

    return account;
  }

  async getOpeningBalance(
    id: string,
    entityId: string,
  ): Promise<GetOpeningBalanceResponseDto> {
    try {
      const openingBalance = await this.prisma.openingBalance.findFirst({
        where: { id, entityId },
        include: OPEN_BALANCE_INCLUDE,
      });

      if (!openingBalance) {
        throw new HttpException(
          'Opening balance not found',
          HttpStatus.NOT_FOUND,
        );
      }

      return openingBalance as unknown as GetOpeningBalanceResponseDto;
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        `Failed to get opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async getOpeningBalanceByEntity(
    entityId: string,
    query: GetOpeningBalancesQueryDto,
  ): Promise<GetOpeningBalancesResponseDto> {
    try {
      const page = query.page || 1;
      const limit = query.limit || 10;
      const skip = (page - 1) * limit;

      const entity = await this.prisma.entity.findUnique({
        where: { id: entityId },
        select: { id: true },
      });

      if (!entity) {
        throw new UnauthorizedException('Entity not found or access denied');
      }

      const whereClause: any = { entityId };
      if (query.search) {
        whereClause.OR = [
          { id: { contains: query.search, mode: 'insensitive' } },
          { note: { contains: query.search, mode: 'insensitive' } },
        ];
      }

      const openingBalances = await this.prisma.openingBalance.findMany({
        where: whereClause,
        include: OPEN_BALANCE_INCLUDE,
        skip,
        take: Number(limit),
        orderBy: { createdAt: 'desc' },
      });

      const totalCount = await this.prisma.openingBalance.count({
        where: whereClause,
      });

      const totalPages = Math.ceil(totalCount / limit);

      return {
        data: openingBalances as unknown as GetOpeningBalanceResponseDto[],
        totalCount,
        totalPages,
        currentPage: page,
        limit,
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        throw error;
      }
      throw new HttpException(
        `Failed to get opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  /**
   * Only metadata (note) may be edited, and only before the entry has been
   * posted. Once Finalized or Reversed, nothing here is mutable — use
   * reverseOpeningBalance() to correct a posted mistake.
   */
  async updateOpeningBalance(
    id: string,
    entityId: string,
    dto: UpdateOpeningBalanceDto,
  ): Promise<GetOpeningBalanceResponseDto> {
    try {
      const existing = await this.prisma.openingBalance.findFirst({
        where: { id, entityId },
      });

      if (!existing) {
        throw new HttpException(
          'Opening balance not found',
          HttpStatus.NOT_FOUND,
        );
      }

      if (existing.status === 'Finalized' || existing.status === 'Reversed') {
        throw new BadRequestException(
          `Cannot update a ${existing.status.toLowerCase()} opening balance. Use the reverse action to correct a posted entry.`,
        );
      }

      if (dto.items && dto.items.length > 0) {
        for (const item of dto.items) {
          const account = await this.prisma.account.findFirst({
            where: { id: item.accountId, entityId },
            select: { id: true },
          });
          if (!account) {
            throw new UnauthorizedException(
              `Account ${item.accountId} not found or access denied`,
            );
          }
        }
      }

      let totalDebit = existing.totalDebit;
      let totalCredit = existing.totalCredit;
      if (dto.items && dto.items.length > 0) {
        totalDebit = round2(dto.items.reduce((sum, i) => sum + i.debit, 0));
        totalCredit = round2(dto.items.reduce((sum, i) => sum + i.credit, 0));
      }
      const difference = round2(totalCredit - totalDebit);

      const result = await this.prisma.$transaction(async (tx) => {
        if (dto.items && dto.items.length > 0) {
          await tx.openingBalanceItem.deleteMany({
            where: { openingBalanceId: id },
          });
        }

        const updated = await tx.openingBalance.update({
          where: { id },
          data: {
            date: dto.date || existing.date,
            fiscalYear:
              dto.fiscalYear !== undefined
                ? dto.fiscalYear
                : existing.fiscalYear,
            totalDebit,
            totalCredit,
            difference,
            note: dto.note !== undefined ? dto.note : existing.note,
          },
        });

        let items: any[] = [];
        if (dto.items && dto.items.length > 0) {
          items = await Promise.all(
            dto.items.map((item) =>
              tx.openingBalanceItem.create({
                data: {
                  openingBalanceId: id,
                  accountId: item.accountId,
                  debit: item.debit,
                  credit: item.credit,
                },
              }),
            ),
          );
        } else {
          items = await tx.openingBalanceItem.findMany({
            where: { openingBalanceId: id },
          });
        }

        return { ...updated, items };
      });

      return result as unknown as GetOpeningBalanceResponseDto;
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new HttpException(
        `Failed to update opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }

  async deleteOpeningBalance(id: string, entityId: string): Promise<void> {
    try {
      const existing = await this.prisma.openingBalance.findFirst({
        where: { id, entityId },
      });

      if (!existing) {
        throw new HttpException(
          'Opening balance not found',
          HttpStatus.NOT_FOUND,
        );
      }

      if (existing.status === 'Finalized' || existing.status === 'Reversed') {
        throw new BadRequestException(
          `Cannot delete a ${existing.status.toLowerCase()} opening balance. Use the reverse action to correct a posted entry.`,
        );
      }

      await this.prisma.$transaction(async (tx) => {
        await tx.openingBalanceItem.deleteMany({
          where: { openingBalanceId: id },
        });
        await tx.openingBalance.delete({ where: { id } });
      });
    } catch (error) {
      if (
        error instanceof HttpException ||
        error instanceof BadRequestException
      ) {
        throw error;
      }
      throw new HttpException(
        `Failed to delete opening balance: ${error instanceof Error ? error.message : String(error)}`,
        HttpStatus.INTERNAL_SERVER_ERROR,
      );
    }
  }
}
