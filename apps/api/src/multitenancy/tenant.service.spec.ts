import { TenantService } from './tenant.service';

const make = (groups: { id: string; name?: string }[]) => {
  const prisma: any = {
    group: {
      findMany: jest.fn().mockResolvedValue(groups.map((g) => ({ id: g.id }))),
      findUnique: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(groups.find((g) => g.id === where.id) ?? null),
      ),
    },
  };
  return { svc: new TenantService(prisma), prisma };
};

describe('TenantService.validateStandaloneConfig', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.DEPLOYMENT_MODE = 'standalone';
    delete process.env.DEFAULT_GROUP_ID;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('uses the only group when DEFAULT_GROUP_ID is not set', async () => {
    const { svc } = make([{ id: 'g1' }]);
    await svc.validateStandaloneConfig();
    expect(process.env.DEFAULT_GROUP_ID).toBe('g1');
  });

  it('refuses to guess between several groups', async () => {
    const { svc } = make([{ id: 'g1' }, { id: 'g2' }]);
    await expect(svc.validateStandaloneConfig()).rejects.toThrow(/more than one group/);
  });

  it('explains how to create the group when there is none', async () => {
    const { svc } = make([]);
    await expect(svc.validateStandaloneConfig()).rejects.toThrow(/STANDALONE_GROUP_NAME/);
  });

  it('still honours an explicit DEFAULT_GROUP_ID', async () => {
    process.env.DEFAULT_GROUP_ID = 'g2';
    const { svc, prisma } = make([{ id: 'g1' }, { id: 'g2', name: 'B' }]);
    await svc.validateStandaloneConfig();
    expect(process.env.DEFAULT_GROUP_ID).toBe('g2');
    expect(prisma.group.findMany).not.toHaveBeenCalled();
  });

  it('does nothing in saas mode', async () => {
    process.env.DEPLOYMENT_MODE = 'saas';
    const { svc, prisma } = make([]);
    await svc.validateStandaloneConfig();
    expect(prisma.group.findMany).not.toHaveBeenCalled();
  });
});
