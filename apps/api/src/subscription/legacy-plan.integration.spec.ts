/**
 * Legacy / billing-exempt groups. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest legacy-plan --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('legacy plan (integration)', () => {
  let prisma: any;
  let svc: any;
  let billing: any;
  let groupId: string;
  let mods: string[] = [];
  let paidTier: any;
  const sfx = Date.now().toString(36);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { SubscriptionService } = await import('./subscription.service');
    const { SubscriptionBillingService } = await import('./subscription-billing.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const noop: any = new Proxy({}, { get: () => async () => undefined });
    svc = new SubscriptionService(prisma, noop, noop, noop, noop);
    billing = new SubscriptionBillingService(prisma, {} as any, svc);

    for (const k of ['a', 'b']) {
      mods.push((await prisma.module.create({ data: { moduleKey: `m${k}${sfx}`, displayName: k, menu: 'T' } })).id);
    }
    groupId = (await prisma.group.create({ data: { name: `L ${sfx}`, legalName: 'L', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `l${sfx}@t.co`, phone: '1', subdomain: `l${sfx}` } })).id;
    paidTier = await prisma.subscriptionTier.create({ data: { name: `Pro ${sfx}`, monthlyPrice: 45000, yearlyPrice: 450000, maxUsers: 3, maxEntities: 1 } });
    // a lapsed trial with a full user quota
    await prisma.subscription.create({
      data: { groupId, subscriptionTierId: paidTier.id, tierName: paidTier.name, maxUsers: 3, maxEntities: 1, usedUsers: 3, usedEntities: 1, isActive: true, endDate: new Date(Date.now() - 86400000) },
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.subscriptionHistory.deleteMany({ where: { groupId } });
    await prisma.subscription.deleteMany({ where: { groupId } });
    await prisma.group.delete({ where: { id: groupId } });
    await prisma.subscriptionTier.deleteMany({ where: { name: { in: ['Legacy', paidTier.name] } } });
    await prisma.module.deleteMany({ where: { id: { in: mods } } });
    await prisma.$disconnect();
  });

  it('before: a full quota blocks a new user', async () => {
    expect((await svc.checkUserLimit(groupId)).allowed).toBe(false);
  });

  it('makes the group legacy: hidden Legacy plan, every module, unlimited, never expires', async () => {
    await svc.setBillingExempt(groupId, true, undefined as any);
    const sub = await prisma.subscription.findUnique({ where: { groupId }, include: { tier: { include: { subscriptionModules: true } } } });
    expect(sub).toMatchObject({ tierName: 'Legacy', billingExempt: true, isActive: true, endDate: null, maxUsers: -1, maxEntities: -1 });
    expect(sub.tier.isPublic).toBe(false);
    const all = await prisma.module.count();
    expect(sub.tier.subscriptionModules).toHaveLength(all);
    expect((await prisma.subscriptionHistory.findFirst({ where: { groupId } })).changeReason).toBe('legacy_billing_exempt');
  });

  it('is unlimited: a "full" group can still add users and entities', async () => {
    await prisma.subscription.update({ where: { groupId }, data: { usedUsers: 500, usedEntities: 80 } });
    expect((await svc.checkUserLimit(groupId)).allowed).toBe(true);
    expect((await svc.checkEntityLimit(groupId)).allowed).toBe(true);
  });

  it('the expiry job skips it, and checkout is refused', async () => {
    const { SubscriptionExpiryCronService } = await import('./subscription-expiry.cron');
    await prisma.subscription.update({ where: { groupId }, data: { endDate: new Date(Date.now() - 86400000) } }); // even if an end date sneaks in
    const cron = new SubscriptionExpiryCronService(prisma, { publish: async () => undefined } as any);
    await cron.checkAndExpireSubscriptions();
    expect((await prisma.subscription.findUnique({ where: { groupId } })).isActive).toBe(true);
    await expect(billing.checkout(groupId, 'u', 'a@b.co', paidTier.id, 'Monthly')).rejects.toThrow(/no payment is needed/);
  });

  it('running it again is harmless; lifting the exemption leaves the plan for a superadmin to set', async () => {
    await svc.setBillingExempt(groupId, true, undefined as any);
    expect(await prisma.subscriptionTier.count({ where: { name: 'Legacy' } })).toBe(1);
    await svc.setBillingExempt(groupId, false, undefined as any);
    expect((await prisma.subscription.findUnique({ where: { groupId } })).billingExempt).toBe(false);
  });
});
