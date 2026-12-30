/**
 * Plan limits on entities and users. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest entity-limits --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('plan limits (integration)', () => {
  let prisma: any;
  let subs: any;
  let entities: any;
  let groupId: string;
  let tier: any;
  const sfx = Date.now().toString(36);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { SubscriptionService } = await import('@/subscription/subscription.service');
    const { EntityService } = await import('./entity.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const noop: any = new Proxy({}, { get: () => async () => undefined });
    subs = new SubscriptionService(prisma, noop, noop, noop, noop);
    entities = new EntityService(prisma, noop, noop, noop, noop, noop, subs);
    groupId = (await prisma.group.create({ data: { name: `L ${sfx}`, legalName: 'L', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `l${sfx}@t.co`, phone: '1', subdomain: `l${sfx}` } })).id;
    tier = await prisma.subscriptionTier.create({ data: { name: `One ${sfx}`, monthlyPrice: 1, yearlyPrice: 1, maxUsers: 2, maxEntities: 1 } });
    await prisma.subscription.create({ data: { groupId, subscriptionTierId: tier.id, tierName: tier.name, maxUsers: 2, maxEntities: 1 } });
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.settings.deleteMany({ where: { groupId } });
    await prisma.entity.deleteMany({ where: { groupId } });
    await prisma.subscription.deleteMany({ where: { groupId } });
    await prisma.group.delete({ where: { id: groupId } });
    await prisma.subscriptionTier.delete({ where: { id: tier.id } });
    await prisma.$disconnect();
  });

  const dto = (n: string): any => ({ name: `${n} ${sfx}`, email: `${n}${sfx}@t.co`, currency: 'USD' });

  it('the first entity is allowed, the second is refused with a clear message', async () => {
    await entities.create(dto('a'), groupId);
    await expect(entities.create(dto('b'), groupId)).rejects.toThrow(/Entity limit \(1\) reached.*Upgrade/);
    expect(await prisma.entity.count({ where: { groupId } })).toBe(1);
  });

  it('deleting an entity frees the slot again', async () => {
    const e = await prisma.entity.findFirst({ where: { groupId } });
    await entities.remove(e.id, groupId);
    await entities.create(dto('c'), groupId);
    expect(await prisma.entity.count({ where: { groupId, deletedAt: null } })).toBe(1);
  });

  it('the user limit refuses once the plan is full', async () => {
    expect((await subs.checkUserLimit(groupId, 2)).allowed).toBe(true);
    expect((await subs.checkUserLimit(groupId, 3)).allowed).toBe(false);
    await prisma.subscription.update({ where: { groupId }, data: { usedUsers: 2 } });
    expect((await subs.checkUserLimit(groupId, 1)).allowed).toBe(false);
  });
});
