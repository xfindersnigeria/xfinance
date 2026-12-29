/**
 * Self-service sign-up. Real Postgres, skipped unless TEST_DATABASE_URL is set:
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest signup --forceExit
 */
export {};
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('signup (integration)', () => {
  let prisma: any;
  let svc: any;
  let processor: any;
  const jobs: { name: string; data: any }[] = [];
  const sfx = Date.now().toString(36);
  let paidTier: any;
  let freeTier: any;
  let roleTemplateId: string | undefined;
  const emails: any[] = [];
  const cleared: string[] = [];

  const dto = (over: any = {}) => ({
    groupName: `Acme ${sfx}`, entityName: 'Abuja Branch', currency: 'NGN', yearEndMonth: 12, yearEndDay: 31,
    tierId: paidTier.id, billingCycle: 'Monthly', fullName: 'Ada Okonkwo', email: `ada${sfx}@acme.test`, password: 'Sup3rSecret', ...over,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { BullmqProcessor } = await import('@/bullmq/bullmq.processor');
    const { SignupService } = await import('./signup.service');
    prisma = new PrismaService();
    await prisma.$connect();
    const bullmq = { addJob: async (name: string, data: any) => void jobs.push({ name, data }) } as any;
    const cache = { delete: async () => undefined } as any;
    svc = new SignupService(prisma, bullmq, cache);
    const email = { renderHtmlTemplate: () => '<p/>', wrapWithBaseTemplate: (h: string) => h, sendEmail: async (m: any) => void emails.push(m) } as any;
    processor = new BullmqProcessor(prisma, email, { invalidateEntityDashboardCache: async () => undefined, delete: async (k: string) => void cleared.push(k) } as any, {} as any);

    paidTier = await prisma.subscriptionTier.create({ data: { name: `Growth ${sfx}`, monthlyPrice: 45000, yearlyPrice: 450000, maxUsers: 10, maxEntities: 3 } });
    freeTier = await prisma.subscriptionTier.create({ data: { name: `Starter ${sfx}`, monthlyPrice: null, yearlyPrice: null, maxUsers: 3, maxEntities: 1 } });
    if (!(await prisma.role.findFirst({ where: { name: 'administrator', isSystemRole: true, groupId: null, scope: 'ADMIN' } }))) {
      roleTemplateId = (await prisma.role.create({ data: { name: 'administrator', isSystemRole: true, scope: 'ADMIN', description: 't' } })).id;
    }
  });

  afterAll(async () => {
    if (!prisma) return;
    const groups = await prisma.group.findMany({ where: { name: { contains: sfx } } });
    for (const g of groups) {
      await prisma.account.deleteMany({ where: { groupId: g.id } });
      await prisma.accountSubCategory.deleteMany({ where: { groupId: g.id } });
      await prisma.accountCategory.deleteMany({ where: { groupId: g.id } });
      await prisma.subscription.deleteMany({ where: { groupId: g.id } });
      await prisma.settings.deleteMany({ where: { groupId: g.id } });
      await prisma.user.deleteMany({ where: { groupId: g.id } });
      await prisma.role.deleteMany({ where: { groupId: g.id } });
      await prisma.entity.deleteMany({ where: { groupId: g.id } });
      await prisma.group.delete({ where: { id: g.id } });
    }
    await prisma.subscriptionTier.deleteMany({ where: { id: { in: [paidTier.id, freeTier.id] } } });
    if (roleTemplateId) await prisma.role.delete({ where: { id: roleTemplateId } });
    await prisma.$disconnect();
  });

  it('creates the group, then the owner, entity and a real trial', async () => {
    const out = await svc.signup(dto());
    expect(out.subdomain).toBe(`acme-${sfx}`);
    expect(jobs).toHaveLength(1);
    await processor.handleCreateGroupDefaults({ id: 'j1', data: jobs[0].data });

    const group = await prisma.group.findUnique({ where: { subdomain: out.subdomain } });
    const owner = await prisma.user.findUnique({ where: { email: `ada${sfx}@acme.test` } });
    expect(owner.groupId).toBe(group.id);
    expect(owner.requirePasswordChange).toBe(false);
    expect(owner.firstName).toBe('Ada');
    expect(owner.lastName).toBe('Okonkwo');
    const bcrypt = await import('bcrypt');
    expect(await bcrypt.compare('Sup3rSecret', owner.password)).toBe(true);

    const entity = await prisma.entity.findFirst({ where: { groupId: group.id } });
    expect(entity).toMatchObject({ name: 'Abuja Branch', currency: 'NGN', yearEnd: 'December 31' });
    expect((await prisma.settings.findFirst({ where: { entityId: entity.id } })).baseCurrency).toBe('NGN');

    // the accounts the postings depend on exist next to the client's standard accounts (regression:
    // the standard accounts seeder used to make the default seeder skip whole subcategories)
    const codes = (await prisma.account.findMany({ where: { entityId: entity.id }, select: { code: true } })).map((a: any) => a.code);
    expect(codes).toEqual(expect.arrayContaining(['2110-01', '3140-01', '4120-01', '5210-01', '5260-01']));
    expect(codes).toContain('3140-02');
    const sub = await prisma.subscription.findUnique({ where: { groupId: group.id } });
    expect(sub.subscriptionTierId).toBe(paidTier.id);
    expect(sub.usedEntities).toBe(1);
    expect(sub.endDate).not.toBeNull(); // trial ends for real
    const days = Math.round((sub.endDate.getTime() - Date.now()) / 86400000);
    expect(days).toBe(out.trialDays);
    expect(emails[0].to).toBe(`ada${sfx}@acme.test`);
    // the superadmin dashboards must not keep showing the old group / active-account counts
    expect(cleared).toEqual(expect.arrayContaining(['subscription:superadmin:stats', 'dashboard:superadmin:stats', 'groups:superadmin:stats']));

    // a retried job changes nothing
    await processor.handleCreateGroupDefaults({ id: 'j1', data: jobs[0].data });
    expect(await prisma.user.count({ where: { groupId: group.id } })).toBe(1);
    expect(await prisma.entity.count({ where: { groupId: group.id } })).toBe(1);
  });

  it('a free plan never expires', async () => {
    jobs.length = 0;
    const out = await svc.signup(dto({ groupName: `Free ${sfx}`, email: `f${sfx}@acme.test`, tierId: freeTier.id }));
    expect(out.trialDays).toBe(0);
    await processor.handleCreateGroupDefaults({ id: 'j2', data: jobs[0].data });
    const group = await prisma.group.findUnique({ where: { subdomain: out.subdomain } });
    expect((await prisma.subscription.findUnique({ where: { groupId: group.id } })).endDate).toBeNull();
  });

  it('an admin-created group gets no default password, only a one-time set-password link', async () => {
    const g = await prisma.group.create({ data: { name: `Adm ${sfx}`, legalName: 'A', logo: {}, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `adm${sfx}@acme.test`, phone: '1', subdomain: `adm${sfx}` } });
    emails.length = 0;
    await processor.handleCreateGroupDefaults({ id: 'j3', data: { groupId: g.id, email: `adm${sfx}@acme.test`, groupName: `Adm ${sfx}`, groupSlug: `adm${sfx}` } });
    const bcrypt = await import('bcrypt');
    const u = await prisma.user.findUnique({ where: { email: `adm${sfx}@acme.test` } });
    expect(await bcrypt.compare('Password123', u.password)).toBe(false);
    const tokens = await prisma.passwordResetOtp.findMany({ where: { email: u.email, used: false } });
    expect(tokens).toHaveLength(1);
    const days = Math.round((tokens[0].expiresAt.getTime() - Date.now()) / 86400000);
    expect(days).toBe(7);
    expect(emails).toHaveLength(1);
    await prisma.passwordResetOtp.deleteMany({ where: { email: u.email } });
  });

  it('refuses a taken email or group name, and an unknown plan', async () => {
    await expect(svc.signup(dto({ groupName: `Other ${sfx}` }))).rejects.toThrow(/already exists/);
    await expect(svc.signup(dto({ email: `new${sfx}@acme.test` }))).rejects.toThrow(/group with this name/);
    await expect(svc.signup(dto({ groupName: `Z ${sfx}`, email: `z${sfx}@acme.test`, tierId: 'nope' }))).rejects.toThrow(/no longer available/);
  });
});
