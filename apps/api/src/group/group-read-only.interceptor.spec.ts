import { GroupReadOnlyInterceptor, forgetReadOnly } from './group-read-only.interceptor';

const ctx = (req: any) => ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => req }) }) as any;
const next = { handle: () => 'handled' } as any;

describe('GroupReadOnlyInterceptor', () => {
  let readOnly = true;
  let lookups = 0;
  const prisma = { group: { findUnique: async () => (lookups++, { readOnly }) } } as any;
  const icp = new GroupReadOnlyInterceptor(prisma);

  beforeEach(() => {
    readOnly = true;
    lookups = 0;
    forgetReadOnly('g1');
  });

  it('blocks writes by a frozen group, with a clear message', async () => {
    await expect(icp.intercept(ctx({ method: 'POST', url: '/api/v1/sales/invoices', user: { groupId: 'g1', systemRole: 'admin' } }), next)).rejects.toThrow(/read-only/);
  });
  it('lets reads, sign-in/out, superadmins and other groups through', async () => {
    expect(await icp.intercept(ctx({ method: 'GET', url: '/x', user: { groupId: 'g1' } }), next)).toBe('handled');
    expect(await icp.intercept(ctx({ method: 'POST', url: '/api/v1/auth/logout', user: { groupId: 'g1' } }), next)).toBe('handled');
    expect(await icp.intercept(ctx({ method: 'POST', url: '/x', user: { groupId: 'g1', systemRole: 'superadmin' } }), next)).toBe('handled');
    readOnly = false;
    expect(await icp.intercept(ctx({ method: 'POST', url: '/x', user: { groupId: 'g2', systemRole: 'admin' } }), next)).toBe('handled');
  });
  it('picks up a change at once when the flag is forgotten, and caches otherwise', async () => {
    const r = ctx({ method: 'POST', url: '/x', user: { groupId: 'g1', systemRole: 'admin' } });
    await expect(icp.intercept(r, next)).rejects.toThrow();
    await expect(icp.intercept(r, next)).rejects.toThrow();
    expect(lookups).toBe(1);
    readOnly = false;
    forgetReadOnly('g1');
    expect(await icp.intercept(r, next)).toBe('handled');
  });
});
