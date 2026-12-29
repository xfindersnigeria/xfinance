/**
 * Group export -> import -> verify. Real Postgres, skipped unless TEST_DATABASE_URL is set
 * (a disposable server; this test creates and drops a second database next to it):
 *   TEST_DATABASE_URL=postgresql://postgres@localhost:55432/xf_test npx jest group-migration --forceExit
 */
export {};
import { execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
const TEST_DB = process.env.TEST_DATABASE_URL;
const d = TEST_DB ? describe : describe.skip;

d('group migration (integration)', () => {
  let prisma: any;
  let src: any;
  let tgt: any;
  let mod: any;
  let dir: string;
  const sfx = Date.now().toString(36);
  const targetName = `xf_target_${sfx}`;
  const targetUrl = () => TEST_DB!.replace(/\/[^/]+$/, `/${targetName}`);
  const ids: Record<string, any> = {};

  const seedGroup = async (k: 'a' | 'b') => {
    const { AccountTransactionType } = await import('prisma/generated/enums');
    const g = await prisma.group.create({ data: { name: `G${k} ${sfx}`, legalName: 'G', logo: { secureUrl: `https://res.cloudinary.com/oldcloud/image/upload/groups/${k}.png`, publicId: `groups/${k}` }, taxId: '1', industry: 'x', address: 'a', city: 'c', province: 'p', postalCode: '1', country: 'NG', email: `g${k}${sfx}@t.co`, phone: '1', subdomain: `g${k}${sfx}` } });
    const e = await prisma.entity.create({ data: { name: `E${k}`, groupId: g.id } });
    await prisma.user.create({ data: { email: `u${k}${sfx}@t.co`, password: 'hash', groupId: g.id, entityId: e.id } });
    await prisma.customer.create({ data: { name: `Cust ${k}`, email: `c${k}${sfx}@t.co`, entityId: e.id, groupId: g.id, phoneNumber: '1', address: 'a', city: 'c', state: 's', postalCode: '1', country: 'NG', companyName: 'x', type: 'Business', paymentTerms: 'Net 30', creditLimit: '0', note: '' } }).catch(() => undefined);
    const type = (await prisma.accountType.findFirst({ where: { name: 'Assets' } })) ?? (await prisma.accountType.create({ data: { code: `TA${sfx}`, name: 'Assets' } }));
    const cat = await prisma.accountCategory.create({ data: { code: `C${k}${sfx}`, name: 'Assets', groupId: g.id, typeId: type.id } });
    const sub = await prisma.accountSubCategory.create({ data: { code: `S${k}${sfx}`, name: 'Cash', categoryId: cat.id, groupId: g.id } });
    const acct = await prisma.account.create({ data: { name: 'Bank', code: '1000', description: 'b', entityId: e.id, groupId: g.id, subCategoryId: sub.id, balance: 1234.56 } });
    const types = Object.values(AccountTransactionType) as string[];
    await prisma.accountTransaction.create({ data: { date: new Date('2026-03-01'), description: 'dep', type: types[0], accountId: acct.id, debitAmount: 1234.56, entityId: e.id, groupId: g.id } });
    await prisma.emailSettings.create({ data: { entityId: e.id, groupId: g.id, smtpHost: 'h', smtpPassword: 'ENCRYPTED' } }).catch(() => undefined);
    await prisma.subscription.create({ data: { groupId: g.id, subscriptionTierId: ids.tier, tierName: 'T', maxUsers: 1, maxEntities: 1 } });
    // an audit row of this group written by a platform superadmin (a user that is NOT part of the group)
    const platformUser = await prisma.user.create({ data: { email: `platform${k}${sfx}@t.co`, password: 'hash', systemRole: 'superadmin' } });
    await prisma.auditLog.create({ data: { userId: platformUser.id, groupId: g.id, module: 'm', method: 'POST', action: 'a', resourceType: 'r', resourceId: 'x', changes: {} } });
    ids[`platform${k}`] = platformUser.id;
    return { groupId: g.id, entityId: e.id };
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = TEST_DB;
    const { PrismaService } = await import('@/prisma/prisma.service');
    const { Client } = await import('pg');
    mod = await import('../../scripts/group-migration');
    prisma = new PrismaService();
    await prisma.$connect();
    ids.tier = (await prisma.subscriptionTier.create({ data: { name: `T${sfx}` } })).id;
    ids.a = await seedGroup('a');
    ids.b = await seedGroup('b');

    const admin = new Client({ connectionString: TEST_DB });
    await admin.connect();
    await admin.query(`create database ${targetName}`);
    await admin.end();
    execSync('npx prisma migrate deploy', { env: { ...process.env, DATABASE_URL: targetUrl() }, stdio: 'ignore' });

    src = new Client({ connectionString: TEST_DB });
    tgt = new Client({ connectionString: targetUrl() });
    await src.connect();
    await tgt.connect();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-'));
  }, 120000);

  afterAll(async () => {
    try {
      await src?.end();
      await tgt?.end();
      if (prisma) {
        for (const k of ['a', 'b']) {
          const g = ids[k]?.groupId;
          if (!g) continue;
          for (const t of ['auditLog', 'accountTransaction', 'account', 'accountSubCategory', 'accountCategory', 'emailSettings', 'customer', 'user', 'subscription', 'entity']) {
            await prisma[t].deleteMany({ where: { groupId: g } }).catch(() => undefined);
          }
          await prisma.group.delete({ where: { id: g } }).catch(() => undefined);
          await prisma.user.delete({ where: { id: ids[`platform${k}`] } }).catch(() => undefined);
        }
        await prisma.subscriptionTier.delete({ where: { id: ids.tier } }).catch(() => undefined);
        await prisma.$disconnect();
      }
      const { Client } = await import('pg');
      const admin = new Client({ connectionString: TEST_DB });
      await admin.connect();
      await admin.query(`drop database if exists ${targetName} with (force)`);
      await admin.end();
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);

  it('classifies tables from the foreign keys', async () => {
    const { classified } = await mod.plan(src);
    const kind = (n: string) => classified.get(n)?.kind;
    expect(kind('Group')).toBe('group');
    expect(kind('Invoice')).toBe('group');
    expect(kind('InvoiceItem')).toBe('child');
    expect(kind('AccountType')).toBe('reference');
    for (const n of mod.EXCLUDED_TABLES) expect(classified.has(n)).toBe(false);
  });

  it('exports only the chosen group, and blanks what cannot travel', async () => {
    const m = await mod.exportGroup(src, `ga${sfx}`, dir);
    const rows = (n: string) => m.tables.find((t: any) => t.name === n)?.rows;
    expect(rows('Group')).toBe(1);
    expect(rows('Entity')).toBe(1);
    expect(rows('User')).toBe(1);
    expect(rows('AccountTransaction')).toBe(1);
    const all = fs.readdirSync(path.join(dir, 'data')).map((f) => fs.readFileSync(path.join(dir, 'data', f), 'utf8')).join('');
    expect(all).not.toContain(`gb${sfx}`); // group B never leaks in
    expect(all).not.toContain('ENCRYPTED'); // SMTP secret is dropped
    const groupRow = JSON.parse(fs.readFileSync(path.join(dir, 'data', 'Group.ndjson'), 'utf8').trim());
    expect(groupRow.subscriptionId).toBeNull();
    expect(fs.readFileSync(path.join(dir, 'cloudinary-assets.txt'), 'utf8')).toContain('oldcloud');
    expect(m.ledger.accountTransactions.debit).toBe('1234.56');
    // the audit row stays, but it no longer points at the platform user who is not moving
    expect(m.nulledReferences).toEqual([{ table: 'AuditLog', column: 'userId', rows: 1 }]);
    expect(fs.readFileSync(path.join(dir, 'data', 'AuditLog.ndjson'), 'utf8')).not.toContain(ids.platforma);
  });

  it('imports into a fresh database, rewrites the Cloudinary account, and verifies clean', async () => {
    await expect(mod.importGroup(tgt, dir, { wipe: false })).rejects.toThrow(/--wipe/);
    const rep = await mod.importGroup(tgt, dir, { wipe: true, rewriteCloud: 'oldcloud=newcloud' });
    expect(rep.tables.length).toBeGreaterThan(5);
    const grp = (await tgt.query(`select logo from "Group"`)).rows;
    expect(grp).toHaveLength(1);
    expect(JSON.stringify(grp[0].logo)).toContain('res.cloudinary.com/newcloud/');
    expect((await tgt.query(`select count(*)::int n from "Subscription"`)).rows[0].n).toBe(0);
    const v = await mod.verifyGroup(tgt, dir);
    expect(v.problems).toEqual([]);
    expect(v.ok).toBe(true);
  });

  it('verification catches tampering', async () => {
    await tgt.query(`update "Account" set "balance" = "balance" + 1`);
    const v = await mod.verifyGroup(tgt, dir);
    expect(v.ok).toBe(false);
    expect(v.problems.join(' ')).toMatch(/Account/);
  });

  it('refuses a target that already has data, and a mismatched schema', async () => {
    await expect(mod.importGroup(tgt, dir, { wipe: true })).rejects.toThrow(/already holds data/);
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...m, lastMigration: 'older' }));
    await expect(mod.importGroup(tgt, dir, { wipe: true })).rejects.toThrow(/Schema mismatch/);
  });
});
