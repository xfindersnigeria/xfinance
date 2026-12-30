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
    svc = new EntityService(prisma, noop, noop, noop, noop, noop, noop, noop);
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

  it('deletes an empty entity together with its settings row (used to be a 500)', async () => {
    const e = await mk('empty');
    await svc.remove(e.id, groupId);
    expect(await prisma.entity.findUnique({ where: { id: e.id } })).toBeNull();
    expect(await prisma.settings.count({ where: { entityId: e.id } })).toBe(0);
  });

  it('refuses, naming why, when the entity has recorded activity', async () => {
    const e = await mk('busy');
    await prisma.journal.create({ data: { description: 'x', date: new Date(), lines: [], reference: `j${sfx}`, entityId: e.id, groupId } });
    await expect(svc.remove(e.id, groupId)).rejects.toThrow(/1 journals/);
    expect(await prisma.entity.findUnique({ where: { id: e.id } })).not.toBeNull();
  });
});
