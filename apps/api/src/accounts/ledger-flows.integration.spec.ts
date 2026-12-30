/**
 * Integration test for the ledger-critical flows: manual journal posting and
 * reversal, and opening-balance correction. Runs against a REAL Postgres, so it
 * is skipped unless TEST_DATABASE_URL points at a disposable database that has
 * had `prisma migrate deploy` applied:
 *
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:5432/xf_test npx jest ledger-flows
 *
 * It creates its own group/entity/accounts and deletes them afterwards.
 */
import { BadRequestException } from '@nestjs/common';

const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('ledger flows (integration)', () => {
  let prisma: any;
  let journals: any;
  let processor: any;
  let openingBalances: any;
  let assets: any;
  let posting: any;
  const queued: any[] = [];

  let groupId: string;
  let entityId: string;
  const acct: Record<string, string> = {};
  const sfx = Date.now().toString(36);

  const bal = async (id: string) =>
    (await prisma.account.findUnique({ where: { id } })).balance as number;

  /** Run every queued posting job through the real processor handler */
  const drain = async () => {
    while (queued.length) {
      const job = queued.shift();
      await processor.handleManualJournalPosting({ id: 'test', data: job });
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { JournalService } = await import('@/accounts/journal/journal.service');
    const { BullmqProcessor } = await import('@/bullmq/bullmq.processor');
    const { OpeningBalanceService } = await import(
      '@/accounts/opening-balance/opening-balance.service'
    );

    prisma = new PrismaService();
    await prisma.$connect();
    const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
    const bullmq = {
      addJob: async (_name: string, data: any) => void queued.push(data),
    } as any;
    journals = new JournalService(prisma, bullmq, cache);
    processor = new BullmqProcessor(prisma, {} as any, cache, {} as any);
    openingBalances = new OpeningBalanceService(prisma, cache);
    const { AssetPostingService } = await import('@/assets-inventory/asset/asset-posting.service');
    const { AssetService } = await import('@/assets-inventory/asset/asset.service');
    posting = new AssetPostingService(prisma);
    assets = new AssetService(prisma, posting);

    const group = await prisma.group.create({
      data: {
        name: `G ${sfx}`, legalName: 'G', logo: {}, taxId: '1', industry: 'x',
        address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG',
        email: `g${sfx}@t.co`, phone: '1', subdomain: `g${sfx}`,
      },
    });
    groupId = group.id;
    const entity = await prisma.entity.create({
      data: { name: `E ${sfx}`, groupId },
    });
    entityId = entity.id;

    const mk = async (typeName: string, code: string, accName: string, accCode: string) => {
      const type =
        (await prisma.accountType.findFirst({ where: { name: typeName } })) ??
        (await prisma.accountType.create({ data: { code: `T${typeName}${sfx}`, name: typeName } }));
      const cat = await prisma.accountCategory.create({
        data: { code: `C${code}${sfx}`, name: typeName, groupId, typeId: type.id },
      });
      const sub = await prisma.accountSubCategory.create({
        data: { code: `S${code}${sfx}`, name: typeName, categoryId: cat.id, groupId },
      });
      const a = await prisma.account.create({
        data: { name: accName, code: accCode, description: accName, entityId, groupId, subCategoryId: sub.id },
      });
      acct[accName] = a.id;
    };
    await mk('Assets', '1', 'Bank', '1000');
    await mk('Revenue', '4', 'Sales', '4000');
    await mk('Equity', '3', 'Opening Balance Equity', '3140-01');
    await mk('Assets', '12', 'Vehicles', '1230-01');
    await mk('Assets', '13', 'Accumulated Depreciation', '1250-01');
    await mk('Expenses', '5', 'Depreciation Expense', '5260-01');
    await mk('Assets', '14', 'Kobo Bank', '1010');
    await mk('Revenue', '41', 'Kobo Sales', '4010');
    await mk('Expenses', '51', 'Kobo Fees', '5010');
    await mk('Equity', '31', 'Directors Equity', '3010');
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.accountTransaction.deleteMany({ where: { entityId } });
    await prisma.assetDepreciationRun.deleteMany({ where: { entityId } });
    await prisma.asset.deleteMany({ where: { entityId } });
    await prisma.assetCategory.deleteMany({ where: { entityId } });
    await prisma.openingBalanceItem.deleteMany({ where: { openingBalance: { entityId } } });
    await prisma.openingBalance.updateMany({ where: { entityId }, data: { reversalOfId: null } });
    await prisma.openingBalance.deleteMany({ where: { entityId } });
    await prisma.journal.updateMany({ where: { entityId }, data: { reversalOfId: null } });
    await prisma.journal.deleteMany({ where: { entityId } });
    await prisma.receiptItem.deleteMany({ where: { receipt: { entityId } } });
    await prisma.receipt.deleteMany({ where: { entityId } });
    await prisma.expenses.deleteMany({ where: { entityId } });
    await prisma.bankAccount.deleteMany({ where: { entityId } });
    await prisma.account.deleteMany({ where: { entityId } });
    await prisma.accountSubCategory.deleteMany({ where: { groupId } });
    await prisma.accountCategory.deleteMany({ where: { groupId } });
    await prisma.entity.deleteMany({ where: { id: entityId } });
    await prisma.group.deleteMany({ where: { id: groupId } });
    await prisma.$disconnect();
  });

  describe('manual journal', () => {
    let journalId: string;
    const lines = () => [
      { accountId: acct['Bank'], description: 'Cash sale', debit: 1000, credit: 0 },
      { accountId: acct['Sales'], description: 'Cash sale', debit: 0, credit: 1000 },
    ];

    it('posts on the journal date, atomically, and only once', async () => {
      const j = await journals.create({
        description: 'Sale', date: '2026-01-15', lines: lines(), entityId, groupId,
      });
      journalId = j.id;
      const job = queued[0];
      await drain();
      expect(await bal(acct['Bank'])).toBe(1000);
      expect(await bal(acct['Sales'])).toBe(1000);

      const txns = await prisma.accountTransaction.findMany({ where: { relatedEntityId: journalId } });
      expect(txns).toHaveLength(2);
      expect(txns.every((t: any) => t.date.toISOString().startsWith('2026-01-15'))).toBe(true);

      // A duplicated / retried job must not post again
      await processor.handleManualJournalPosting({ id: 'dup', data: job });
      expect(await bal(acct['Bank'])).toBe(1000);
    });

    it('refuses to edit or delete a posted journal', async () => {
      await expect(journals.update(journalId, { description: 'x' }, entityId)).rejects.toThrow(BadRequestException);
      await expect(journals.remove(journalId, entityId)).rejects.toThrow(BadRequestException);
    });

    it('returns each leg with its account name and totals', async () => {
      const detail = await journals.findOneDetailed(journalId, entityId);
      expect(detail.lines.map((l: any) => l.accountName)).toEqual(['Bank', 'Sales']);
      expect(detail.totalDebit).toBe(1000);
      expect(detail.totalCredit).toBe(1000);
    });

    it('reverses to zero, links both entries, and only once', async () => {
      const reversal = await journals.reverse(journalId, entityId, groupId, { reason: 'wrong customer' });
      await drain();
      expect(await bal(acct['Bank'])).toBe(0);
      expect(await bal(acct['Sales'])).toBe(0);

      const original = await prisma.journal.findUnique({ where: { id: journalId } });
      expect(original.status).toBe('Reversed');
      expect(original.reversalReason).toBe('wrong customer');
      expect(reversal.reversalOfId).toBe(journalId);

      await expect(journals.reverse(journalId, entityId, groupId, {})).rejects.toThrow(/already been reversed/);
      await expect(journals.reverse(reversal.id, entityId, groupId, {})).rejects.toThrow(/cannot itself be reversed/);

      const detail = await journals.findOneDetailed(journalId, entityId);
      expect(detail.reversedBy.id).toBe(reversal.id);
    });

    it('rejects an unbalanced edit of a draft', async () => {
      const draft = await journals.create({
        description: 'Draft', date: '2026-02-01', status: 'Draft', lines: lines(), entityId, groupId,
      });
      await expect(
        journals.update(
          draft.id,
          { lines: [{ accountId: acct['Bank'], description: 'x', debit: 5, credit: 0 }] } as any,
          entityId,
        ),
      ).rejects.toThrow(/not balanced/);
    });
  });

  describe('opening balance correction', () => {
    let obId: string;
    const ob = (amount: number) => ({
      date: new Date('2026-01-01'),
      items: [{ accountId: acct['Bank'], debit: amount, credit: 0 }],
    });

    it('creates, then corrects atomically (reverse + repost)', async () => {
      const created = await openingBalances.createOpeningBalance(entityId, groupId, ob(5000) as any);
      obId = created.id;
      expect(await bal(acct['Bank'])).toBe(5000);
      expect(await bal(acct['Opening Balance Equity'])).toBe(5000);

      const corrected = await openingBalances.correctOpeningBalance(obId, entityId, groupId, {
        ...ob(7000), reason: 'typo',
      } as any);
      expect(await bal(acct['Bank'])).toBe(7000);
      expect(await bal(acct['Opening Balance Equity'])).toBe(7000);
      expect(corrected.status).toBe('Finalized');
      expect((await prisma.openingBalance.findUnique({ where: { id: obId } })).status).toBe('Reversed');

      // Posted on the opening date so period reports include it
      const t = await prisma.accountTransaction.findFirst({
        where: { relatedEntityId: corrected.id, accountId: acct['Bank'] },
      });
      expect(t.date.toISOString().startsWith('2026-01-01')).toBe(true);

      obId = corrected.id;
    });

    it('cannot be reversed twice at the same time', async () => {
      const results = await Promise.allSettled([
        openingBalances.reverseOpeningBalance(obId, entityId, groupId, { reason: 'a' }),
        openingBalances.reverseOpeningBalance(obId, entityId, groupId, { reason: 'b' }),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await bal(acct['Bank'])).toBe(0);
      // put it back for the next test
      const again = await openingBalances.createOpeningBalance(entityId, groupId, ob(7000) as any);
      obId = again.id;
    });

    it('blocks a correction once the account has had activity, and changes nothing', async () => {
      await journals.create({
        description: 'Later sale', date: '2026-03-01', entityId, groupId,
        lines: [
          { accountId: acct['Bank'], description: 's', debit: 100, credit: 0 },
          { accountId: acct['Sales'], description: 's', debit: 0, credit: 100 },
        ],
      });
      await drain();
      const before = await bal(acct['Bank']);

      await expect(
        openingBalances.correctOpeningBalance(obId, entityId, groupId, { ...ob(9000), reason: 'x' } as any),
      ).rejects.toThrow(/adjusting journal/);

      expect(await bal(acct['Bank'])).toBe(before);
      expect((await prisma.openingBalance.findUnique({ where: { id: obId } })).status).toBe('Finalized');
    });
  });
  describe('fixed assets', () => {
    const now = new Date();
    // Bought on the 1st of the year before last: 10%/yr on 1,200,000 = 10,000 a month
    const purchase = `${now.getUTCFullYear() - 2}-01-01`;
    let categoryId: string;
    let assetId: string;
    let purchaseJournalId: string;

    const prev = (() => {
      const idx = now.getUTCFullYear() * 12 + now.getUTCMonth() - 1;
      return { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
    })();

    it('posts the purchase on creation: Dr asset account, Cr the chosen account', async () => {
      const cat = await prisma.assetCategory.create({
        data: { name: 'Vehicles', depreciationRate: 10, costAccountId: acct['Vehicles'], entityId, groupId },
      });
      categoryId = cat.id;
      const bankBefore = await bal(acct['Bank']);

      const asset = await assets.create(
        {
          name: 'Hilux', categoryId, purchaseDate: purchase, purchaseCost: 1_200_000,
          autoPost: true, paymentAccountId: acct['Bank'],
        },
        entityId, 'user', groupId,
      );
      assetId = asset.id;
      purchaseJournalId = asset.journalId;
      expect(asset.journalId).toBeTruthy();
      expect(await bal(acct['Vehicles'])).toBe(1_200_000);
      expect(await bal(acct['Bank'])).toBe(bankBefore - 1_200_000);
    });

    it('does not create the asset when the posting cannot be made', async () => {
      const cat = await prisma.assetCategory.create({
        data: { name: 'No account', depreciationRate: 10, entityId, groupId },
      });
      await expect(
        assets.create(
          { name: 'Orphan', categoryId: cat.id, purchaseDate: purchase, purchaseCost: 500, autoPost: true, paymentAccountId: acct['Bank'] },
          entityId, 'user', groupId,
        ),
      ).rejects.toThrow(/asset account/);
      expect(await prisma.asset.count({ where: { entityId, name: 'Orphan' } })).toBe(0);
    });

    it('locks cost and blocks deletion while the asset is posted', async () => {
      await expect(assets.update(assetId, { purchaseCost: 5 }, entityId)).rejects.toThrow(/posted to the ledger/);
      await expect(assets.remove(assetId, entityId)).rejects.toThrow(/posted to the ledger/);
      // Non-financial edits are still fine
      await expect(assets.update(assetId, { name: 'Hilux 2' }, entityId)).resolves.toBeDefined();
    });

    it('posts one closed month of depreciation, once', async () => {
      const r = await posting.runMonth(entityId, groupId, prev.year, prev.month);
      expect(r.amount).toBe(10_000);
      expect(await bal(acct['Depreciation Expense'])).toBe(10_000);
      // contra-asset: the credit lowers an asset-type balance
      expect(await bal(acct['Accumulated Depreciation'])).toBe(-10_000);

      await expect(posting.runMonth(entityId, groupId, prev.year, prev.month)).rejects.toThrow(/already been posted/);
      expect(await bal(acct['Depreciation Expense'])).toBe(10_000);
    });

    it('refuses an unfinished month and a double-click race posts once', async () => {
      await expect(
        posting.runMonth(entityId, groupId, now.getUTCFullYear(), now.getUTCMonth() + 1),
      ).rejects.toThrow(/has ended/);

      const idx = prev.year * 12 + prev.month - 2;
      const other = { year: Math.floor(idx / 12), month: (idx % 12) + 1 };
      const results = await Promise.allSettled([
        posting.runMonth(entityId, groupId, other.year, other.month),
        posting.runMonth(entityId, groupId, other.year, other.month),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(await bal(acct['Depreciation Expense'])).toBe(20_000);
    });

    it('lists posted runs and does not offer posted months again', async () => {
      const o = await posting.getOverview(entityId);
      expect(o.runs.length).toBeGreaterThanOrEqual(2);
      expect(o.pending.some((p: any) => p.year === prev.year && p.month === prev.month)).toBe(false);
    });

    it('finds the depreciation accounts when the default code is missing (renamed to 5260-02)', async () => {
      const exp = await prisma.account.findUnique({ where: { id: acct['Depreciation Expense'] } });
      await prisma.account.update({ where: { id: exp.id }, data: { code: '5260-02', name: 'Depreciation & Amortization' } });
      const found = await (posting as any).findAccount(entityId, '5260-01', 'Depreciation Expense');
      expect(found?.id).toBe(exp.id);
      await prisma.account.update({ where: { id: exp.id }, data: { code: exp.code, name: exp.name } });
    });

    it('cannot reverse a depreciation journal, but reversing the purchase un-posts the asset', async () => {
      const run = await prisma.assetDepreciationRun.findFirst({ where: { entityId } });
      await expect(journals.reverse(run.journalId, entityId, groupId, {})).rejects.toThrow(/depreciation run/);

      await journals.reverse(purchaseJournalId, entityId, groupId, { reason: 'wrong account' });
      await drain();
      const asset = await prisma.asset.findUnique({ where: { id: assetId } });
      expect(asset.journalId).toBeNull();
      expect(await bal(acct['Vehicles'])).toBe(0);
      // ...so it can now be posted again or deleted
      await expect(assets.remove(assetId, entityId)).resolves.toBeDefined();
    });
  });
  describe('asset bulk import', () => {
    let importCat: string;
    const date = `${new Date().getUTCFullYear() - 2}-01-01`;

    it('imports good rows, reports bad ones, and a retry creates nothing twice', async () => {
      const cat = await prisma.assetCategory.create({
        data: { name: 'Import Vehicles', depreciationRate: 20, costAccountId: acct['Vehicles'], entityId, groupId },
      });
      importCat = cat.id;
      const body = {
        importId: 'imp-test-1',
        items: [
          { key: '2', name: 'Van', category: 'import vehicles', purchaseDate: date, purchaseCost: 1000 },
          { key: '3', name: 'Bad date', category: 'Import Vehicles', purchaseDate: 'soon', purchaseCost: 10 },
          { key: '4', name: 'Bad cat', category: 'Spaceships', purchaseDate: date, purchaseCost: 10 },
          { key: '5', name: 'Free', category: '', purchaseDate: date, purchaseCost: 0 },
        ],
      };
      const first = await assets.bulkImport(body, entityId, groupId);
      expect(first.imported).toBe(1);
      expect(first.failed.map((f: any) => f.row).sort()).toEqual(['3', '4', '5']);

      const again = await assets.bulkImport(body, entityId, groupId);
      expect(again.imported).toBe(0);
      expect(again.alreadyImported).toBe(1);
      expect(await prisma.asset.count({ where: { entityId, categoryId: importCat } })).toBe(1);
    });

    it('posts each imported asset once, even when the import is retried', async () => {
      const before = await bal(acct['Vehicles']);
      const body = {
        importId: 'imp-test-2',
        autoPost: true,
        paymentAccountId: acct['Bank'],
        items: [
          { key: '2', name: 'Truck A', category: 'Import Vehicles', purchaseDate: date, purchaseCost: 3000 },
          { key: '3', name: 'Truck B', category: 'Import Vehicles', purchaseDate: date, purchaseCost: 2000 },
        ],
      };
      const first = await assets.bulkImport(body, entityId, groupId);
      expect(first.posted).toBe(2);
      expect(await bal(acct['Vehicles'])).toBe(before + 5000);

      const again = await assets.bulkImport(body, entityId, groupId);
      expect(again.posted).toBe(0);
      expect(await bal(acct['Vehicles'])).toBe(before + 5000);
    });

    it('rejects a posting import for a category with no asset account, row by row', async () => {
      await prisma.assetCategory.create({
        data: { name: 'No Acct Import', depreciationRate: 10, entityId, groupId },
      });
      const r = await assets.bulkImport(
        {
          importId: 'imp-test-3',
          autoPost: true,
          paymentAccountId: acct['Bank'],
          items: [{ key: '2', name: 'X', category: 'No Acct Import', purchaseDate: date, purchaseCost: 10 }],
        },
        entityId,
        groupId,
      );
      expect(r.imported).toBe(0);
      expect(r.failed[0].message).toMatch(/no asset account/);
    });
  });

  describe('amounts with kobo', () => {
    it('posts decimal amounts exactly and keeps the running balance to the kobo', async () => {
      for (const amt of [53.75, 53.75, 0.1, 0.2]) {
        await journals.create({
          description: 'Kobo', date: '2026-02-01', entityId, groupId,
          lines: [
            { accountId: acct['Kobo Bank'], description: 'in', debit: amt, credit: 0 },
            { accountId: acct['Kobo Sales'], description: 'in', debit: 0, credit: amt },
          ],
        });
      }
      await drain();
      expect(Math.abs((await bal(acct['Kobo Bank'])) - 107.8)).toBeLessThan(0.005);
      const last = await prisma.accountTransaction.findFirst({
        where: { accountId: acct['Kobo Bank'] }, orderBy: [{ createdAt: 'desc' }],
      });
      expect(Math.abs(last.runningBalance - 107.8)).toBeLessThan(0.005);
    });

    it('accepts a journal whose lines only balance after floating-point error (0.1 + 0.2 = 0.3)', async () => {
      await journals.create({
        description: 'Split', date: '2026-02-02', entityId, groupId,
        lines: [
          { accountId: acct['Kobo Bank'], description: 'a', debit: 0.1, credit: 0 },
          { accountId: acct['Kobo Bank'], description: 'b', debit: 0.2, credit: 0 },
          { accountId: acct['Kobo Sales'], description: 'c', debit: 0, credit: 0.3 },
        ],
      });
      await drain();
    });

    it('still rejects a journal that is out by one kobo', async () => {
      await expect(
        journals.create({
          description: 'Off', date: '2026-02-03', entityId, groupId,
          lines: [
            { accountId: acct['Kobo Bank'], description: 'a', debit: 100.01, credit: 0 },
            { accountId: acct['Kobo Sales'], description: 'b', debit: 0, credit: 100 },
          ],
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('bulk import keeps kobo on expenses and receipts', async () => {
      const { ExpensesService } = await import('@/purchases/expenses/expenses.service');
      const { ReceiptService } = await import('@/sales/receipt/receipt.service');
      const bullmq = { addJob: async () => undefined, addBulkJobs: async () => undefined } as any;
      const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
      const expenses = new ExpensesService(prisma, {} as any, bullmq, cache);
      const receipts = new ReceiptService(prisma, bullmq, cache, {} as any);

      const e: any = await expenses.bulkImportExpenses(
        { importId: `k${sfx}`, paymentAccountId: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-02-05', description: 'NIP charge', amount: 53.75, expenseAccountId: acct['Kobo Fees'] },
        ] } as any, entityId, groupId,
      );
      expect(e.failed).toHaveLength(0);
      const exp = await prisma.expenses.findFirst({ where: { entityId, description: { contains: 'NIP charge' } } });
      expect(exp.amount).toBe(53.75);

      const r: any = await receipts.bulkImportReceipts(
        { importId: `r${sfx}`, depositTo: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-02-06', description: 'Customer transfer', amount: 1200.5 },
        ] } as any, entityId, groupId,
      );
      expect(r.failed).toHaveLength(0);
      const rec = await prisma.receipt.findFirst({ where: { entityId, depositTo: acct['Kobo Bank'] }, orderBy: { createdAt: 'desc' } });
      expect(rec.total).toBe(1200.5);
      await prisma.receiptItem.deleteMany({ where: { receiptId: rec.id } });
      await prisma.receipt.deleteMany({ where: { entityId } });
      await prisma.expenses.deleteMany({ where: { entityId } });
    });

    it('posts expenses and receipts on the transaction date, not the day they were posted', async () => {
      const { ExpensesService } = await import('@/purchases/expenses/expenses.service');
      const { ReceiptService } = await import('@/sales/receipt/receipt.service');
      const jobs: any[] = [];
      const bullmq = { addJob: async () => undefined, addBulkJobs: async (j: any[]) => void jobs.push(...j) } as any;
      const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
      const expenses = new ExpensesService(prisma, {} as any, bullmq, cache);
      const receipts = new ReceiptService(prisma, bullmq, cache, {} as any);

      await expenses.bulkImportExpenses(
        { importId: `dx${sfx}`, paymentAccountId: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-01-31', description: 'Back-dated fee', amount: 80, expenseAccountId: acct['Kobo Fees'] },
        ] } as any, entityId, groupId,
      );
      await receipts.bulkImportReceipts(
        { importId: `dr${sfx}`, depositTo: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-01-17', description: 'Back-dated income', amount: 90, incomeAccountId: acct['Kobo Sales'] },
        ] } as any, entityId, groupId,
      );
      const expenseJob = jobs.find((j) => j.data?.expenseId);
      const receiptJob = jobs.find((j) => j.data?.receiptId);
      await processor.handleExpenseJournalPosting({ id: 'dx', data: expenseJob.data });
      await processor.handleReceiptJournalPosting({ id: 'dr', data: receiptJob.data });

      const day = (d: Date) => d.toISOString().slice(0, 10);
      const eTx = await prisma.accountTransaction.findMany({ where: { entityId, relatedEntityId: expenseJob.data.expenseId } });
      const rTx = await prisma.accountTransaction.findMany({ where: { entityId, relatedEntityId: receiptJob.data.receiptId } });
      expect(eTx.length).toBeGreaterThan(0);
      expect(rTx.length).toBeGreaterThan(0);
      eTx.forEach((t: any) => expect(day(t.date)).toBe('2026-01-31'));
      rTx.forEach((t: any) => expect(day(t.date)).toBe('2026-01-17'));
      // the journals carry the transaction date too, and the posting time is still recorded
      const ej = await prisma.journal.findFirst({ where: { entityId, reference: eTx[0].reference } });
      expect(day(ej.date)).toBe('2026-01-31');
      expect(eTx[0].createdAt.getTime()).toBeGreaterThan(new Date('2026-06-01').getTime());
      const exp = await prisma.expenses.findUnique({ where: { id: expenseJob.data.expenseId } });
      expect(exp.postedAt).toBeTruthy();

      // Rows posted the old way (stamped with the posting time) are corrected by the backfill,
      // which previews first and only changes anything with --apply
      const now = new Date();
      await prisma.accountTransaction.updateMany({ where: { entityId, relatedEntityId: expenseJob.data.expenseId }, data: { date: now } });
      await prisma.journal.updateMany({ where: { entityId, reference: eTx[0].reference }, data: { date: now } });
      const { execFileSync } = await import('child_process');
      const run = (...args: string[]) =>
        execFileSync('npx', ['ts-node', 'seeders/backfill-transaction-dates.ts', ...args], {
          cwd: process.cwd(), env: process.env, encoding: 'utf8',
        });
      const preview = run();
      expect(preview).toContain('DRY RUN');
      const still = await prisma.accountTransaction.findFirst({ where: { entityId, relatedEntityId: expenseJob.data.expenseId } });
      expect(day(still.date)).toBe(day(now));
      run('--apply');
      const fixed = await prisma.accountTransaction.findMany({ where: { entityId, relatedEntityId: expenseJob.data.expenseId } });
      fixed.forEach((t: any) => expect(day(t.date)).toBe('2026-01-31'));
      expect(day((await prisma.journal.findFirst({ where: { entityId, reference: eTx[0].reference } })).date)).toBe('2026-01-31');
      expect(run('--apply')).toContain('0 ledger rows, 0 journals'); // idempotent

      // An expense posted to the wrong account can be reversed from the journal list
      // (it used to fail: "not posted to the ledger yet, or created by another module")
      const reversal = await journals.reverse(ej.id, entityId, groupId, { reason: 'wrong account' });
      expect(reversal.reversalOfId).toBe(ej.id);
      await drain();
      expect((await prisma.journal.findUnique({ where: { id: ej.id } })).status).toBe('Reversed');
      const reversedExp = await prisma.expenses.findUnique({ where: { id: expenseJob.data.expenseId } });
      expect(reversedExp.status).toBe('reversed');
      expect(reversedExp.reversalReason).toBe('wrong account');
      await expect(expenses.deleteExpense(expenseJob.data.expenseId, entityId)).rejects.toThrow(/reversed/);

      await prisma.accountTransaction.deleteMany({ where: { entityId, relatedEntityId: { in: [expenseJob.data.expenseId, receiptJob.data.receiptId, reversal.id] } } });
      await prisma.receiptItem.deleteMany({ where: { receipt: { entityId } } });
      await prisma.receipt.deleteMany({ where: { entityId } });
      await prisma.expenses.deleteMany({ where: { entityId } });
    });

    it('credits the income account chosen for a receipt, and rejects a non-revenue one', async () => {
      const { ReceiptService } = await import('@/sales/receipt/receipt.service');
      const jobs: any[] = [];
      const bullmq = { addJob: async () => undefined, addBulkJobs: async (j: any[]) => void jobs.push(...j) } as any;
      const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
      const receipts = new ReceiptService(prisma, bullmq, cache, {} as any);
      const r: any = await receipts.bulkImportReceipts(
        { importId: `inc${sfx}`, depositTo: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-02-07', description: 'Consulting', amount: 500.25, incomeAccountId: acct['Kobo Sales'] },
          { key: '2', date: '2026-02-07', description: 'Bad account', amount: 10, incomeAccountId: acct['Kobo Fees'] },
        ] } as any, entityId, groupId,
      );
      expect(r.imported).toBe(1);
      expect(r.failed).toEqual([{ row: '2', message: expect.stringContaining('not a revenue account') }]);
      const before = await bal(acct['Kobo Sales']);
      await processor.handleReceiptJournalPosting({ id: 'inc', data: jobs[0].data });
      expect(Math.abs((await bal(acct['Kobo Sales'])) - before - 500.25)).toBeLessThan(0.005);
      await prisma.accountTransaction.deleteMany({ where: { entityId, description: { contains: 'BRCT' } } });
      await prisma.receiptItem.deleteMany({ where: { receipt: { entityId } } });
      await prisma.receipt.deleteMany({ where: { entityId } });
    });
  });

  describe('owner contributions and drawings', () => {
    it('post as plain equity journals, once, and only against equity accounts', async () => {
      const { OwnerEntriesService } = await import('@/accounts/journal/owner-entries.service');
      const svc = new OwnerEntriesService(prisma, { invalidateEntityDashboardCache: async () => undefined } as any);
      const body = {
        importId: `own${sfx}`,
        bankAccountId: acct['Kobo Bank'],
        items: [
          { key: '1', date: '2026-03-01', description: 'Director top-up', amount: 750.5, kind: 'contribution', equityAccountId: acct['Directors Equity'] },
          { key: '2', date: '2026-03-02', description: 'Director withdrawal', amount: 200.25, kind: 'drawing', equityAccountId: acct['Directors Equity'] },
          { key: '3', date: '2026-03-02', description: 'Wrong account', amount: 10, kind: 'drawing', equityAccountId: acct['Kobo Fees'] },
          { key: '4', date: '2026-03-02', description: 'Wrong kind', amount: 10, kind: 'income', equityAccountId: acct['Directors Equity'] },
        ],
      } as any;
      const bank0 = await bal(acct['Kobo Bank']);
      const eq0 = await bal(acct['Directors Equity']);

      const r: any = await svc.bulkImport(body, entityId, groupId);
      expect(r.imported).toBe(2);
      expect(r.failed.map((f: any) => f.row).sort()).toEqual(['3', '4']);
      // contribution +750.50, drawing -200.25 on both the bank and the (credit-normal) equity account
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 550.25)).toBeLessThan(0.005);
      expect(Math.abs((await bal(acct['Directors Equity'])) - eq0 - 550.25)).toBeLessThan(0.005);

      const js = await prisma.journal.findMany({ where: { entityId, id: { startsWith: `bown_own${sfx}` } } });
      expect(js).toHaveLength(2);
      for (const j of js) {
        const ls = j.lines as any[];
        expect(ls.reduce((t, l) => t + l.debit, 0)).toBe(ls.reduce((t, l) => t + l.credit, 0));
      }

      // a retry of the same import posts nothing more
      const again: any = await svc.bulkImport(body, entityId, groupId);
      expect(again.imported).toBe(0);
      expect(again.alreadyImported).toBe(2);
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 550.25)).toBeLessThan(0.005);
    });

    it('a drawing posted as a contribution is corrected atomically, keeping the audit trail', async () => {
      const { OwnerEntriesService } = await import('@/accounts/journal/owner-entries.service');
      const svc = new OwnerEntriesService(prisma, { invalidateEntityDashboardCache: async () => undefined } as any);
      const bank0 = await bal(acct['Kobo Bank']);
      const eq0 = await bal(acct['Directors Equity']);
      // The mistake: money went OUT of the bank but was entered as a contribution
      await svc.bulkImport(
        { importId: `fix${sfx}`, bankAccountId: acct['Kobo Bank'], items: [
          { key: '1', date: '2026-04-13', description: 'TRF TO UNIS FARMS', amount: 40000, kind: 'contribution', equityAccountId: acct['Directors Equity'] },
        ] } as any, entityId, groupId);
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 40000)).toBeLessThan(0.005);
      const wrong = await prisma.journal.findFirst({ where: { entityId, id: { startsWith: `bown_fix${sfx}` } } });

      // contribution cannot be money out; a reason is required; wrong account refused - nothing changes
      await expect(svc.correct(wrong.id, { direction: 'out', kind: 'contribution', accountId: acct['Directors Equity'], reason: 'x' }, entityId, groupId)).rejects.toThrow(/money coming in/);
      await expect(svc.correct(wrong.id, { direction: 'out', kind: 'drawing', accountId: acct['Kobo Fees'], reason: 'x' }, entityId, groupId)).rejects.toThrow(/equity account/);
      await expect(svc.correct(wrong.id, { direction: 'out', kind: 'drawing', accountId: acct['Directors Equity'] } as any, entityId, groupId)).rejects.toThrow(/reason/);
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 40000)).toBeLessThan(0.005);

      const r: any = await svc.correct(wrong.id, { direction: 'out', kind: 'drawing', accountId: acct['Directors Equity'], reason: 'Statement shows a debit' }, entityId, groupId);
      // back to where it started, minus the 40,000 that really left
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 + 40000)).toBeLessThan(0.005);
      expect(Math.abs((await bal(acct['Directors Equity'])) - eq0 + 40000)).toBeLessThan(0.005);
      const orig = await prisma.journal.findUnique({ where: { id: wrong.id } });
      expect(orig.status).toBe('Reversed');
      const fixed = await prisma.journal.findUnique({ where: { id: r.correctedId } });
      expect(fixed.reference.startsWith('OWD')).toBe(true);
      expect(fixed.date.toISOString().slice(0, 10)).toBe('2026-04-13');
      // a second correction of the same (now reversed) entry is refused
      await expect(svc.correct(wrong.id, { direction: 'out', kind: 'drawing', accountId: acct['Directors Equity'], reason: 'again' }, entityId, groupId)).rejects.toThrow(/posted, not yet reversed/);
    });

    it('an imported expense that was really a drawing is corrected, and the expense stops counting', async () => {
      const { ExpensesService } = await import('@/purchases/expenses/expenses.service');
      const { ReceiptService } = await import('@/sales/receipt/receipt.service');
      const { OwnerEntriesService } = await import('@/accounts/journal/owner-entries.service');
      const jobs: any[] = [];
      const bullmq = { addJob: async () => undefined, addBulkJobs: async (j: any[]) => void jobs.push(...j) } as any;
      const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
      const expenses = new ExpensesService(prisma, {} as any, bullmq, cache);
      const receipts = new ReceiptService(prisma, bullmq, cache, {} as any);
      const svc = new OwnerEntriesService(prisma, cache);
      const bank0 = await bal(acct['Kobo Bank']);
      const fees0 = await bal(acct['Kobo Fees']);
      const eq0 = await bal(acct['Directors Equity']);
      await expenses.bulkImportExpenses({ importId: `cx${sfx}`, paymentAccountId: acct['Kobo Bank'], items: [
        { key: '1', date: '2026-02-10', description: 'Was really the director', amount: 300, expenseAccountId: acct['Kobo Fees'] },
      ] } as any, entityId, groupId);
      await receipts.bulkImportReceipts({ importId: `cr${sfx}`, depositTo: acct['Kobo Bank'], items: [
        { key: '1', date: '2026-02-11', description: 'Was really owner money', amount: 500, incomeAccountId: acct['Kobo Sales'] },
      ] } as any, entityId, groupId);
      const ej = jobs.filter((j) => j.data?.expenseId).pop();
      const rj = jobs.filter((j) => j.data?.receiptId).pop();
      await processor.handleExpenseJournalPosting({ id: 'cx', data: ej.data });
      await processor.handleReceiptJournalPosting({ id: 'cr', data: rj.data });
      const expJ = await prisma.journal.findFirst({ where: { entityId, reference: { startsWith: 'EXP' }, description: { contains: ej.data.expenseId ? '' : '' } }, orderBy: { createdAt: 'desc' } });
      const rctJ = await prisma.journal.findFirst({ where: { entityId, reference: { startsWith: 'RCT' } }, orderBy: { createdAt: 'desc' } });
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 200)).toBeLessThan(0.005); // -300 + 500

      // an expense is money OUT: it cannot be corrected into income, and the other way round
      await expect(svc.correct(expJ.id, { direction: 'out', kind: 'income', accountId: acct['Kobo Sales'], reason: 'x' }, entityId, groupId)).rejects.toThrow(/money coming in/);
      // the account must fit the type: an expense account for an expense
      await expect(svc.correct(expJ.id, { direction: 'out', kind: 'expense', accountId: acct['Directors Equity'], reason: 'x' }, entityId, groupId)).rejects.toThrow(/expense account/);

      const r1: any = await svc.correct(expJ.id, { direction: 'out', kind: 'drawing', accountId: acct['Directors Equity'], reason: 'It was a drawing' }, entityId, groupId);
      const r2: any = await svc.correct(rctJ.id, { direction: 'in', kind: 'contribution', accountId: acct['Directors Equity'], reason: 'It was owner money' }, entityId, groupId);
      expect(r1.corrected).toMatch(/^OWD/);
      expect(r2.corrected).toMatch(/^OWC/);
      // the bank is unchanged (still out 300 and in 500); the expense and the income disappear; equity carries both
      expect(Math.abs((await bal(acct['Kobo Bank'])) - bank0 - 200)).toBeLessThan(0.005);
      expect(Math.abs((await bal(acct['Kobo Fees'])) - fees0)).toBeLessThan(0.005);
      expect(Math.abs((await bal(acct['Directors Equity'])) - eq0 - 200)).toBeLessThan(0.005);
      const exp = await prisma.expenses.findUnique({ where: { id: ej.data.expenseId } });
      const rec = await prisma.receipt.findUnique({ where: { id: rj.data.receiptId } });
      expect(exp.status).toBe('reversed');
      expect(rec.status).toBe('Void');
      // and a corrected entry can itself be corrected again (e.g. to an expense account), once
      const again: any = await svc.correct(r1.correctedId, { direction: 'out', kind: 'expense', accountId: acct['Kobo Fees'], reason: 'Changed our mind' }, entityId, groupId);
      expect(again.corrected).toMatch(/^COR/);
      expect(Math.abs((await bal(acct['Kobo Fees'])) - fees0 - 300)).toBeLessThan(0.005);
    });

    it('exports an account ledger for a date range: opening + movements = closing, rows in date order', async () => {
      const { ledgerStatement } = await import('@/accounts/account-transaction/ledger-order.util');
      const all: any = await ledgerStatement(prisma, acct['Kobo Bank'], entityId);
      expect(all.rows.length).toBeGreaterThan(3);
      expect(all.openingBalance).toBe(0);
      // oldest first, and each balance follows from the one before
      for (let i = 1; i < all.rows.length; i++) {
        expect(all.rows[i].date >= all.rows[i - 1].date).toBe(true);
        expect(Math.abs(all.rows[i].balance - all.rows[i - 1].balance - (all.rows[i].debit - all.rows[i].credit))).toBeLessThan(0.006); // bank = asset
      }
      const mid = all.rows[Math.floor(all.rows.length / 2)].date;
      const part: any = await ledgerStatement(prisma, acct['Kobo Bank'], entityId, mid, undefined);
      expect(part.rows.every((r: any) => r.date >= mid)).toBe(true);
      expect(part.rows.length).toBeLessThan(all.rows.length);
      // what the account held when the period began, plus the period's movement, is what it held at the end
      expect(Math.abs(part.openingBalance + part.totalDebit - part.totalCredit - part.closingBalance)).toBeLessThan(0.006);
      expect(part.closingBalance).toBe(all.closingBalance);
      const none: any = await ledgerStatement(prisma, acct['Kobo Bank'], entityId, '2999-01-01', '2999-12-31');
      expect(none.rows).toHaveLength(0);
      expect(none.closingBalance).toBe(all.closingBalance); // nothing in the window: it still held that much
    });

    it('a bank transfer moves money between two banks, and is not booked twice from the other statement', async () => {
      const { OwnerEntriesService } = await import('@/accounts/journal/owner-entries.service');
      const svc = new OwnerEntriesService(prisma, { invalidateEntityDashboardCache: async () => undefined } as any);
      const src = await prisma.account.findUnique({ where: { id: acct['Kobo Bank'] } });
      const { id: _i, createdAt: _c, updatedAt: _u, ...rest } = src as any;
      const other = await prisma.account.create({ data: { ...rest, name: `Second Bank ${sfx}`, code: `1199-${sfx}`, balance: 0 } });
      for (const [a, n] of [[acct['Kobo Bank'], 'A'], [other.id, 'B']] as const) {
        await prisma.bankAccount.create({ data: { accountName: n, bankName: 'Test', accountType: 'current', currency: 'NGN', accountNumber: `${n}${sfx}`, linkedAccountId: a, entityId, groupId } });
      }
      const a0 = await bal(acct['Kobo Bank']);
      const b0 = await bal(other.id);
      const bad: any = await svc.bulkImport({ importId: `t0${sfx}`, bankAccountId: acct['Kobo Bank'], items: [
        { key: '1', date: '2026-05-01', description: 'to self', amount: 5, kind: 'transfer', direction: 'out', counterAccountId: acct['Kobo Bank'] },
        { key: '2', date: '2026-05-01', description: 'to an expense', amount: 5, kind: 'transfer', direction: 'out', counterAccountId: acct['Kobo Fees'] },
        { key: '3', date: '2026-05-01', description: 'no direction', amount: 5, kind: 'transfer', counterAccountId: other.id },
      ] } as any, entityId, groupId);
      expect(bad.imported).toBe(0);
      expect(bad.failed).toHaveLength(3);

      // Statement of bank A: 1,000 went out to bank B
      const first: any = await svc.bulkImport({ importId: `t1${sfx}`, bankAccountId: acct['Kobo Bank'], items: [
        { key: '1', date: '2026-05-02', description: 'Interbank transfer', amount: 1000, kind: 'transfer', direction: 'out', counterAccountId: other.id },
      ] } as any, entityId, groupId);
      expect(first.imported).toBe(1);
      expect(Math.abs((await bal(acct['Kobo Bank'])) - a0 + 1000)).toBeLessThan(0.005);
      expect(Math.abs((await bal(other.id)) - b0 - 1000)).toBeLessThan(0.005);

      // Statement of bank B shows the same 1,000 arriving: already booked, nothing more is posted
      const second: any = await svc.bulkImport({ importId: `t2${sfx}`, bankAccountId: other.id, items: [
        { key: '9', date: '2026-05-02', description: 'Interbank transfer', amount: 1000, kind: 'transfer', direction: 'in', counterAccountId: acct['Kobo Bank'] },
      ] } as any, entityId, groupId);
      expect(second.imported).toBe(0);
      expect(second.alreadyBooked).toEqual(['9']);
      expect(Math.abs((await bal(acct['Kobo Bank'])) - a0 + 1000)).toBeLessThan(0.005);
      expect(Math.abs((await bal(other.id)) - b0 - 1000)).toBeLessThan(0.005);
    });
  });
});
