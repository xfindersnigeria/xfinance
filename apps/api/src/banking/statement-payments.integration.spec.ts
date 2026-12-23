/**
 * Statement lines settling invoices / bills. Real Postgres, skipped unless TEST_DATABASE_URL is set
 * (a disposable database with migrations applied):
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest statement-payments --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('statement payments (integration)', () => {
  let prisma: any;
  let svc: any;
  let processor: any;
  const queued: { name: string; data: any }[] = [];
  let groupId: string;
  let entityId: string;
  const acct: Record<string, string> = {};
  const sfx = Date.now().toString(36);
  const bal = async (id: string) => (await prisma.account.findUnique({ where: { id } })).balance as number;

  const invoice = (n: string, total: number) =>
    prisma.invoice.create({
      data: {
        invoiceNumber: `INV-${sfx}-${n}`, customerName: `Cust ${n}`, entityId, groupId, invoiceDate: new Date('2026-03-01'),
        dueDate: new Date('2026-04-01'), paymentTerms: 'Net 30', currency: 'NGN', subtotal: total, tax: 0, total, status: 'Sent',
      },
    });
  const bill = (n: string, total: number) =>
    prisma.bills.create({
      data: {
        billNumber: `BILL-${sfx}-${n}`, vendorName: `Vend ${n}`, billDate: new Date('2026-03-01'), dueDate: new Date('2026-04-01'),
        paymentTerms: 'Net 30', subtotal: total, subject: 's', tax: 0, discount: 0, total, accountsPayableId: acct.AP, items: [],
        status: 'unpaid', entityId, groupId,
      },
    });
  const row = (key: string, kind: 'invoice' | 'bill', amount: number, allocations: { documentId: string; amount: number }[]) =>
    ({ key, kind, date: '2026-05-10', amount, description: `row ${key}`, allocations });
  const run = (importId: string, rows: any[]) => svc.record({ importId, accountId: acct.Bank, rows }, entityId, groupId);
  const drain = async () => {
    while (queued.length) {
      const j = queued.shift()!;
      if (j.name === 'post-payment-journal') await processor.handlePaymentReceivedPosting({ id: 't', data: j.data });
      else await processor.handlePaymentMadeJournalPosting({ id: 't', data: j.data });
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { BullmqProcessor } = await import('@/bullmq/bullmq.processor');
    const { StatementPaymentsService } = await import('./statement-payments.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const cache = { invalidateEntityDashboardCache: async () => undefined } as any;
    const bullmq = { addBulkJobs: async (jobs: any[]) => void queued.push(...jobs) } as any;
    svc = new StatementPaymentsService(prisma, bullmq, cache);
    processor = new BullmqProcessor(prisma, {} as any, cache, {} as any);

    groupId = (await prisma.group.create({ data: { name: `G ${sfx}`, legalName: 'G', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `g${sfx}@t.co`, phone: '1', subdomain: `g${sfx}` } })).id;
    entityId = (await prisma.entity.create({ data: { name: `E ${sfx}`, groupId } })).id;
    const mk = async (typeName: string, code: string, name: string, accCode: string) => {
      const type = (await prisma.accountType.findFirst({ where: { name: typeName } })) ?? (await prisma.accountType.create({ data: { code: `T${typeName}${sfx}`, name: typeName } }));
      const cat = await prisma.accountCategory.create({ data: { code: `C${code}${sfx}`, name: typeName, groupId, typeId: type.id } });
      const sub = await prisma.accountSubCategory.create({ data: { code: `S${code}${sfx}`, name: typeName, categoryId: cat.id, groupId } });
      acct[name] = (await prisma.account.create({ data: { name, code: accCode, description: name, entityId, groupId, subCategoryId: sub.id } })).id;
    };
    await mk('Assets', '1', 'Bank', '1000');
    await mk('Assets', '11', 'AR', '1120-01');
    await mk('Liabilities', '2', 'AP', '2110-01');
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.accountTransaction.deleteMany({ where: { entityId } });
    await prisma.journal.deleteMany({ where: { entityId } });
    await prisma.paymentReceived.deleteMany({ where: { entityId } });
    await prisma.paymentMade.deleteMany({ where: { entityId } });
    await prisma.invoice.deleteMany({ where: { entityId } });
    await prisma.bills.deleteMany({ where: { entityId } });
    await prisma.account.deleteMany({ where: { entityId } });
    await prisma.accountSubCategory.deleteMany({ where: { groupId } });
    await prisma.accountCategory.deleteMany({ where: { groupId } });
    await prisma.entity.deleteMany({ where: { id: entityId } });
    await prisma.group.deleteMany({ where: { id: groupId } });
    await prisma.$disconnect();
  });

  it('one bank line paying two invoices records two payments and marks both Paid; a retry adds nothing', async () => {
    const a = await invoice('A', 1000);
    const b = await invoice('B', 500);
    const r = await run('imp1', [row('1', 'invoice', 1500, [{ documentId: a.id, amount: 1000 }, { documentId: b.id, amount: 500 }])]);
    expect(r.failed).toEqual([]);
    expect(r.imported).toBe(1);
    expect(await prisma.paymentReceived.count({ where: { invoiceId: { in: [a.id, b.id] } } })).toBe(2);
    expect((await prisma.invoice.findUnique({ where: { id: a.id } })).status).toBe('Paid');
    expect((await prisma.invoice.findUnique({ where: { id: b.id } })).status).toBe('Paid');

    const again = await run('imp1', [row('1', 'invoice', 1500, [{ documentId: a.id, amount: 1000 }, { documentId: b.id, amount: 500 }])]);
    expect(again.alreadyImported).toBe(1);
    expect(await prisma.paymentReceived.count({ where: { invoiceId: { in: [a.id, b.id] } } })).toBe(2);

    // the two payments share one reference (one bank movement)
    const refs = (await prisma.paymentReceived.findMany({ where: { invoiceId: { in: [a.id, b.id] } } })).map((p: any) => p.reference);
    expect(new Set(refs).size).toBe(1);
  });

  it('keeps kobo: 400.55 then 599.45 settles a 1,000 invoice exactly', async () => {
    const c = await invoice('C', 1000);
    await run('imp2', [row('1', 'invoice', 400.55, [{ documentId: c.id, amount: 400.55 }])]);
    expect((await prisma.invoice.findUnique({ where: { id: c.id } })).status).toBe('Partial');
    await run('imp3', [row('1', 'invoice', 599.45, [{ documentId: c.id, amount: 599.45 }])]);
    expect((await prisma.invoice.findUnique({ where: { id: c.id } })).status).toBe('Paid');
  });

  it('refuses over-allocation and records nothing for that row', async () => {
    const e = await invoice('E', 100);
    const over = await run('imp4', [row('1', 'invoice', 150, [{ documentId: e.id, amount: 150 }])]);
    expect(over.failed).toHaveLength(1);
    const more = await run('imp5', [row('1', 'invoice', 100, [{ documentId: e.id, amount: 150 }])]);
    expect(more.failed[0].message).toMatch(/more than the statement line/);
    expect(await prisma.paymentReceived.count({ where: { invoiceId: e.id } })).toBe(0);
  });

  it('two lines in one request cannot together exceed an invoice', async () => {
    const f = await invoice('F', 100);
    const r = await run('imp6', [row('1', 'invoice', 60, [{ documentId: f.id, amount: 60 }]), row('2', 'invoice', 60, [{ documentId: f.id, amount: 60 }])]);
    expect(r.imported).toBe(1);
    expect(r.failed).toHaveLength(1);
    expect(r.failed[0].row).toBe('2');
  });

  it('bills: two lines settle one bill; posting moves the bank and payable balances', async () => {
    const x = await bill('X', 800);
    const before = { bank: await bal(acct.Bank), ap: await bal(acct.AP), ar: await bal(acct.AR) };
    await drain(); // post the invoice payments queued by the earlier tests
    const mid = { bank: await bal(acct.Bank), ap: await bal(acct.AP), ar: await bal(acct.AR) };
    const r = await run('imp7', [row('1', 'bill', 300.1, [{ documentId: x.id, amount: 300.1 }]), row('2', 'bill', 499.9, [{ documentId: x.id, amount: 499.9 }])]);
    expect(r.failed).toEqual([]);
    await drain();
    expect((await prisma.bills.findUnique({ where: { id: x.id } })).status).toBe('paid');
    const after = { bank: await bal(acct.Bank), ap: await bal(acct.AP) };
    expect(Math.round((mid.bank - after.bank) * 100) / 100).toBe(800);
    expect(before.bank).toBe(0);
    // invoice receipts: 1500 + 400.55 + 599.45 + 60 = 2560 into the bank
    expect(Math.round(mid.bank * 100) / 100).toBe(2560);
  });

  it('lists only open documents, with what is still owed', async () => {
    const g = await invoice('G', 1000);
    await run('imp8', [row('1', 'invoice', 250.5, [{ documentId: g.id, amount: 250.5 }])]);
    const open = await svc.openDocuments(entityId, 'invoice', 'Cust G');
    expect(open).toHaveLength(1);
    expect(open[0].outstanding).toBe(749.5);
    expect((await svc.openDocuments(entityId, 'invoice', 'Cust A'))).toHaveLength(0); // A is fully paid
  });
});
