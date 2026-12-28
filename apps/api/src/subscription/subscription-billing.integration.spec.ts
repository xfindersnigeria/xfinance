/**
 * Paystack checkout -> plan applied once. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest subscription-billing --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('subscription billing (integration)', () => {
  let prisma: any;
  let billing: any;
  let paystack: any;
  let groupId: string;
  let otherGroupId: string;
  let tier: any;
  const sfx = Date.now().toString(36);
  let verifyResult: any;
  const refreshed: string[] = [];

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { SubscriptionBillingService } = await import('./subscription-billing.service');
    const { PaystackService } = await import('./paystack.service');
    prisma = new PrismaService();
    await prisma.$connect();
    paystack = new PaystackService();
    paystack.initialize = async (i: any) => ({ authorization_url: `https://pay.test/${i.reference}`, reference: i.reference });
    paystack.verify = async () => verifyResult;
    billing = new SubscriptionBillingService(prisma, paystack, { refreshAfterPlanChange: async (g: string) => void refreshed.push(g) } as any);

    const mkGroup = async (n: string) =>
      (await prisma.group.create({ data: { name: `G${n} ${sfx}`, legalName: 'G', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `${n}${sfx}@t.co`, phone: '1', subdomain: `g${n}${sfx}` } })).id;
    groupId = await mkGroup('a');
    otherGroupId = await mkGroup('b');
    tier = await prisma.subscriptionTier.create({ data: { name: `Pro ${sfx}`, monthlyPrice: 45000, yearlyPrice: 450000, maxUsers: 10, maxEntities: 3 } });
    // an expired trial
    await prisma.subscription.create({
      data: { groupId, subscriptionTierId: tier.id, tierName: tier.name, maxUsers: 1, maxEntities: 1, isActive: false, billingEndDate: new Date(Date.now() - 86400000), endDate: new Date(Date.now() - 86400000) },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.subscriptionPayment.deleteMany({ where: { groupId: { in: [groupId, otherGroupId] } } });
    await prisma.subscriptionHistory.deleteMany({ where: { groupId: { in: [groupId, otherGroupId] } } });
    await prisma.subscription.deleteMany({ where: { groupId: { in: [groupId, otherGroupId] } } });
    await prisma.group.deleteMany({ where: { id: { in: [groupId, otherGroupId] } } });
    await prisma.subscriptionTier.delete({ where: { id: tier.id } });
    await prisma.$disconnect();
  });

  const start = async (cycle: 'Monthly' | 'Annual' = 'Monthly') => {
    const out = await billing.checkout(groupId, 'u1', 'a@b.co', tier.id, cycle);
    return out.reference as string;
  };
  const paid = (ref: string, amount: number) => ({ status: 'success', reference: ref, amount, currency: 'NGN', id: 99, channel: 'card' });

  it('refuses checkout for a plan with no price', async () => {
    const free = await prisma.subscriptionTier.create({ data: { name: `Free ${sfx}`, monthlyPrice: null, yearlyPrice: null } });
    await expect(billing.checkout(groupId, 'u1', 'a@b.co', free.id, 'Monthly')).rejects.toThrow(/no monthly price/);
    await prisma.subscriptionTier.delete({ where: { id: free.id } });
  });

  it('applies the plan once even when the return page and webhook race', async () => {
    const ref = await start();
    verifyResult = paid(ref, 4500000);
    await Promise.all([billing.confirm(ref, groupId), billing.confirm(ref), billing.confirm(ref, groupId)]);
    const sub = await prisma.subscription.findUnique({ where: { groupId } });
    expect(sub.isActive).toBe(true);
    const days = Math.round((sub.endDate.getTime() - Date.now()) / 86400000);
    expect(days).toBeGreaterThanOrEqual(28);
    expect(days).toBeLessThanOrEqual(31);
    expect(await prisma.subscriptionHistory.count({ where: { groupId } })).toBe(1);
    expect((await prisma.subscriptionPayment.findUnique({ where: { reference: ref } })).status).toBe('Paid');
    expect(refreshed.length).toBe(1);
  });

  it('a second payment for the same plan adds time on top of what is left', async () => {
    const before = (await prisma.subscription.findUnique({ where: { groupId } })).endDate as Date;
    const ref = await start('Annual');
    verifyResult = paid(ref, 45000000);
    await billing.confirm(ref, groupId);
    const after = (await prisma.subscription.findUnique({ where: { groupId } })).endDate as Date;
    const years = (after.getTime() - before.getTime()) / 86400000 / 365;
    expect(years).toBeGreaterThan(0.99);
    expect(years).toBeLessThan(1.01);
  });

  it('rejects a wrong amount and leaves the payment pending', async () => {
    const ref = await start();
    verifyResult = paid(ref, 100);
    await expect(billing.confirm(ref, groupId)).rejects.toThrow(/does not match/);
    expect((await prisma.subscriptionPayment.findUnique({ where: { reference: ref } })).status).toBe('Pending');
  });

  it('stays pending until Paystack says success, and will not confirm another group\'s payment', async () => {
    const ref = await start();
    verifyResult = { status: 'abandoned', reference: ref, amount: 4500000, currency: 'NGN', id: 1 };
    expect((await billing.confirm(ref, groupId)).status).toBe('Pending');
    await expect(billing.confirm(ref, otherGroupId)).rejects.toThrow(/not found/i);
  });

  it('checks the webhook signature', () => {
    process.env.PAYSTACK_SECRET_KEY = 'sk_test_unit';
    const body = Buffer.from('{"event":"charge.success"}');
    const sig = require('crypto').createHmac('sha512', 'sk_test_unit').update(body).digest('hex');
    expect(paystack.isValidSignature(body, sig)).toBe(true);
    expect(paystack.isValidSignature(body, sig.replace(/.$/, '0'))).toBe(false);
    expect(paystack.isValidSignature(Buffer.from('{"event":"x"}'), sig)).toBe(false);
    expect(paystack.isValidSignature(undefined, sig)).toBe(false);
    delete process.env.PAYSTACK_SECRET_KEY;
    expect(paystack.isValidSignature(body, sig)).toBe(false);
  });
});
