/**
 * Customer statement maths (opening / charges / payments / closing for any date range).
 * Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest customer-statement --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('customer statement (integration)', () => {
  let prisma: any;
  let svc: any;
  let groupId: string;
  let entityId: string;
  let customerId: string;
  let bankId: string;
  const sfx = Date.now().toString(36);

  const inv = async (n: string, date: string, total: number, status: string, pays: { amount: number; at: string }[] = []) => {
    const i = await prisma.invoice.create({
      data: {
        invoiceNumber: `INV-${sfx}-${n}`, customerId, entityId, groupId, invoiceDate: new Date(date), dueDate: new Date('2027-01-01'),
        paymentTerms: 'Net 30', currency: 'NGN', subtotal: total, tax: 0, total, status,
      },
    });
    for (const [k, p] of pays.entries()) {
      await prisma.paymentReceived.create({
        data: {
          id: `t${sfx}${n}${k}`, paymentNumber: `PAY-${sfx}-${n}-${k}`, invoiceId: i.id, amount: p.amount, total, currency: 'NGN',
          paidAt: new Date(p.at), paymentMethod: 'Bank Transfer', depositTo: bankId, reference: 'r', entityId, groupId, postingStatus: 'Success',
        },
      });
    }
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { DocumentEmailService } = await import('./document-email.service');
    prisma = new PrismaService();
    await prisma.$connect();
    svc = new DocumentEmailService(prisma, {} as any, {} as any);
    groupId = (await prisma.group.create({ data: { name: `G ${sfx}`, legalName: 'G', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `g${sfx}@t.co`, phone: '1', subdomain: `g${sfx}` } })).id;
    entityId = (await prisma.entity.create({ data: { name: `E ${sfx}`, groupId } })).id;
    customerId = (await prisma.customer.create({ data: { type: 'Business', name: 'Cust', email: `c${sfx}@t.co`, phoneNumber: '1', companyName: 'C', address: 'a', city: 'c', state: 's', postalCode: '1', paymentTerms: 'Net 30', creditLimit: '0', entityId, groupId } })).id;
    const type = (await prisma.accountType.findFirst({ where: { name: 'Assets' } })) ?? (await prisma.accountType.create({ data: { code: `TA${sfx}`, name: 'Assets' } }));
    const cat = await prisma.accountCategory.create({ data: { code: `C1${sfx}`, name: 'Assets', groupId, typeId: type.id } });
    const sub = await prisma.accountSubCategory.create({ data: { code: `S1${sfx}`, name: 'Assets', categoryId: cat.id, groupId } });
    bankId = (await prisma.account.create({ data: { name: 'Bank', code: '1000', description: 'Bank', entityId, groupId, subCategoryId: sub.id } })).id;
    // Feb: invoice 100,000, part-paid 30,000 in Feb. March: invoice 50,000.50, payment 20,000 (against the Feb invoice) in March. Draft never counts.
    await inv('A', '2026-02-10', 100000, 'Partial', [{ amount: 30000, at: '2026-02-20' }, { amount: 20000, at: '2026-03-15' }]);
    await inv('B', '2026-03-05', 50001, 'Sent');
    await inv('C', '2026-03-06', 999, 'Draft');
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.paymentReceived.deleteMany({ where: { entityId } });
    await prisma.invoice.deleteMany({ where: { entityId } });
    await prisma.customer.deleteMany({ where: { entityId } });
    await prisma.account.deleteMany({ where: { entityId } });
    await prisma.accountSubCategory.deleteMany({ where: { groupId } });
    await prisma.accountCategory.deleteMany({ where: { groupId } });
    await prisma.entity.deleteMany({ where: { groupId } });
    await prisma.group.deleteMany({ where: { id: groupId } });
    await prisma.$disconnect();
  });

  it('March: opening is what was owed at 1 March, then charges, payments and closing', async () => {
    const s = await svc.buildStatement(customerId, entityId, new Date('2026-03-01T00:00:00Z'), new Date('2026-03-31T23:59:59Z'));
    expect(s.opening).toBe(70000); // 100,000 invoiced - 30,000 paid in Feb
    expect(s.charges).toBe(50001);
    expect(s.payments).toBe(20000);
    expect(Math.round(s.closing * 100) / 100).toBe(100001);
    expect(s.rows.map((r: any) => r.description.split(' ')[0])).toEqual(['Invoice', 'Payment']);
    expect(s.outstanding.map((o: any) => o.balance).sort((a: number, b: number) => b - a)).toEqual([50001, 50000]);
  });

  it('a range before any invoice is empty, a customer with no activity gets a zero statement', async () => {
    const s = await svc.buildStatement(customerId, entityId, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-31T23:59:59Z'));
    expect(s).toBeNull();
    const view = await svc.customerStatement(customerId, entityId, new Date('2026-01-01T00:00:00Z'), new Date('2026-01-31T23:59:59Z'));
    expect(view.statement.closing).toBe(0);
    expect(view.statement.rows).toEqual([]);
  });

  it('refuses a customer from another entity', async () => {
    await expect(svc.customerStatement(customerId, 'someone-else', new Date(), new Date())).rejects.toThrow('Customer not found');
  });
});
