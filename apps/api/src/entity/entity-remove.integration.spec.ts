/**
 * Deleting an entity. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest entity-remove --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('entity removal (integration)', () => {
  let prisma: any;
  let svc: any;
  let groupId: string;
  const sfx = Date.now().toString(36);

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { EntityService } = await import('./entity.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const noop: any = new Proxy({}, { get: () => async () => undefined });
    const subsStub: any = { decrementEntityCount: async () => undefined, incrementEntityCount: async () => undefined, checkEntityLimit: async () => ({ allowed: true }) };
    svc = new EntityService(prisma, noop, noop, noop, noop, noop, subsStub);
    groupId = (await prisma.group.create({ data: { name: `E ${sfx}`, legalName: 'E', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `e${sfx}@t.co`, phone: '1', subdomain: `e${sfx}` } })).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.entity.deleteMany({ where: { groupId } }).catch(() => undefined);
    await prisma.settings.deleteMany({ where: { groupId } });
    await prisma.entity.deleteMany({ where: { groupId } });
    await prisma.group.delete({ where: { id: groupId } });
    await prisma.$disconnect();
  });

  const mk = async (key: string) => {
    const e = await prisma.entity.create({ data: { name: `${key} ${sfx}`, groupId, email: `${key}${sfx}@t.co` } });
    await prisma.settings.create({ data: { entityId: e.id, groupId, baseCurrency: 'NGN', multiCurrency: false } });
    return e;
  };

  it('soft delete hides the entity but keeps all its data, and restore brings it back', async () => {
    const e = await mk('busy');
    await prisma.journal.create({ data: { description: 'x', date: new Date(), lines: [], reference: `j${sfx}`, entityId: e.id, groupId } });
    await svc.remove(e.id, groupId, 'someone');

    const row = await prisma.entity.findUnique({ where: { id: e.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.deletedById).toBe('someone');
    expect(await prisma.journal.count({ where: { entityId: e.id } })).toBe(1); // books untouched

    const active = await svc.findAll({ page: 1, limit: 50 }, groupId);
    expect(active.entities.map((x: any) => x.id)).not.toContain(e.id);
    const deleted = await svc.findAll({ page: 1, limit: 50, deleted: 'true' }, groupId);
    expect(deleted.entities.map((x: any) => x.id)).toContain(e.id);

    await expect(svc.remove(e.id, groupId)).rejects.toThrow(/already deleted/);
    await svc.restore(e.id, groupId);
    expect((await prisma.entity.findUnique({ where: { id: e.id } })).deletedAt).toBeNull();
    await expect(svc.restore(e.id, groupId)).rejects.toThrow(/not deleted/);
  });

  it('a deleted entity frees its plan slot, and restoring it is refused when the plan is full again', async () => {
    const { SubscriptionService } = await import('@/subscription/subscription.service');
    const noop: any = new Proxy({}, { get: () => async () => undefined });
    const subs = new SubscriptionService(prisma, noop, noop, noop, noop);
    const { EntityService } = await import('./entity.service');
    const real = new EntityService(prisma, noop, noop, noop, noop, noop, subs);
    const tier = await prisma.subscriptionTier.create({ data: { name: `T ${sfx}`, monthlyPrice: 1, yearlyPrice: 1, maxUsers: 2, maxEntities: 1 } });
    const g2 = (await prisma.group.create({ data: { name: `S ${sfx}`, legalName: 'S', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `s${sfx}@t.co`, phone: '1', subdomain: `s${sfx}` } })).id;
    await prisma.subscription.create({ data: { groupId: g2, subscriptionTierId: tier.id, tierName: tier.name, maxUsers: 2, maxEntities: 1 } });
    try {
      const a = await real.create({ name: `a ${sfx}`, email: `sa${sfx}@t.co` } as any, g2);
      await real.remove(a.id, g2);
      const b = await real.create({ name: `b ${sfx}`, email: `sb${sfx}@t.co` } as any, g2); // slot is free again
      await expect(real.restore(a.id, g2)).rejects.toThrow(/Entity limit/);
      await real.remove(b.id, g2);
      // a deleted name cannot be silently reused
      await expect(real.create({ name: `a ${sfx}`, email: `sc${sfx}@t.co` } as any, g2)).rejects.toThrow(/deleted list/);
      await real.restore(a.id, g2);
    } finally {
      await prisma.settings.deleteMany({ where: { groupId: g2 } });
      await prisma.entity.deleteMany({ where: { groupId: g2 } });
      await prisma.subscription.deleteMany({ where: { groupId: g2 } });
      await prisma.group.delete({ where: { id: g2 } });
      await prisma.subscriptionTier.delete({ where: { id: tier.id } });
    }
  });
});
