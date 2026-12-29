/**
 * Groups table: plan / status / MRR and its filter. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest group-status --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('groups table status + MRR (integration)', () => {
  let prisma: any;
  let svc: any;
  const sfx = Date.now().toString(36);
  const ids: Record<string, string> = {};
  let tier: any;
  const old = new Date(Date.now() - 90 * 86400000);

  const mk = async (key: string) =>
    (ids[key] = (await prisma.group.create({ data: { name: `${key} ${sfx}`, legalName: key, logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `${key}${sfx}@t.co`, phone: '1', subdomain: `${key}${sfx}` } })).id);
  const sub = (groupId: string, extra: any) =>
    prisma.subscription.create({ data: { groupId, subscriptionTierId: tier.id, tierName: tier.name, maxUsers: 3, maxEntities: 1, ...extra } });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { GroupService } = await import('./group.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const noop: any = new Proxy({}, { get: () => async () => undefined });
    svc = new GroupService(prisma, noop, noop, noop);
    tier = await prisma.subscriptionTier.create({ data: { name: `T ${sfx}`, monthlyPrice: 45000, yearlyPrice: 450000, maxUsers: 3, maxEntities: 1 } });

    await sub(await mk('trial'), { startDate: new Date() });
    await sub(await mk('paidold'), { startDate: old });
    await sub(await mk('paidnew'), { startDate: new Date() });
    await prisma.subscriptionPayment.create({ data: { groupId: ids.paidnew, tierId: tier.id, tierName: tier.name, billingCycle: 'Annual', amount: 450000, reference: `r${sfx}`, status: 'Paid', paidAt: new Date() } });
    await sub(await mk('legacy'), { startDate: new Date(), billingExempt: true });
    await sub(await mk('off'), { startDate: old, isActive: false });
    await mk('none');
  });

  afterAll(async () => {
    if (!prisma) return;
    const gs = Object.values(ids);
    await prisma.subscriptionPayment.deleteMany({ where: { groupId: { in: gs } } });
    await prisma.subscription.deleteMany({ where: { groupId: { in: gs } } });
    await prisma.group.deleteMany({ where: { id: { in: gs } } });
    await prisma.subscriptionTier.delete({ where: { id: tier.id } });
    await prisma.$disconnect();
  });

  const row = async (key: string) => {
    const res = await svc.findAll({ page: 1, limit: 100, search: `${key} ${sfx}` });
    return res.groups.find((g: any) => g.id === ids[key]);
  };

  it('labels plan, status and MRR for each kind of group', async () => {
    expect(await row('trial')).toMatchObject({ status: 'Trial', plan: tier.name, mrr: 0 });
    expect(await row('paidold')).toMatchObject({ status: 'Active', mrr: 45000 });
    expect(await row('paidnew')).toMatchObject({ status: 'Active', mrr: 37500 }); // yearly 450000 / 12
    expect(await row('legacy')).toMatchObject({ status: 'Active', plan: 'Legacy', mrr: 0 });
    expect(await row('off')).toMatchObject({ status: 'Suspended', mrr: 0 });
    expect(await row('none')).toMatchObject({ status: 'No plan', plan: 'No plan', mrr: 0 });
  });

  it('the status filter returns exactly the matching groups, and matches the stat cards', async () => {
    const mine = Object.values(ids);
    for (const [status, expected] of [['Trial', ['trial']], ['Active', ['paidold', 'paidnew', 'legacy']], ['Suspended', ['off']]] as const) {
      const res = await svc.findAll({ page: 1, limit: 100, status });
      const got = res.groups.filter((g: any) => mine.includes(g.id)).map((g: any) => g.id).sort();
      expect(got).toEqual(expected.map((k) => ids[k]).sort());
      expect(res.pagination.total).toBe(res.groups.length);
    }
    const stats = await svc.getSuperadminGroupStats();
    const trial = await svc.findAll({ page: 1, limit: 100, status: 'Trial' });
    const active = await svc.findAll({ page: 1, limit: 100, status: 'Active' });
    expect(stats.trialGroups).toBe(trial.pagination.total);
    expect(stats.activeGroups).toBe(active.pagination.total);
  });

  it('dashboard MRR counts only paying groups, in whole naira', async () => {
    const { mrrLines } = await import('./mrr.util');
    const mine = Object.values(ids);
    const lines = (await mrrLines(prisma)).filter((l: any) => mine.includes(l.groupId));
    expect(lines.map((l: any) => [l.groupId, l.mrr]).sort()).toEqual(
      [[ids.paidold, 45000], [ids.paidnew, 37500]].sort(),
    );
  });
});
