import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../prisma/generated/client';
import 'dotenv/config';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});

const prisma = new PrismaClient({ adapter });

/**
 * Default fixed-asset classes with their straight-line annual depreciation
 * rates (percent of cost). Admins can rename/re-rate or add more afterwards.
 */
const DEFAULT_ASSET_CATEGORIES = [
  { name: 'Motor vehicle', depreciationRate: 20, costAccountCode: '1230-01' },
  { name: 'Plant & Machinery', depreciationRate: 15, costAccountCode: '1220-01' },
  { name: 'Furniture & Fittings', depreciationRate: 10, costAccountCode: '1240-01' },
  { name: 'Office Equipment', depreciationRate: 10, costAccountCode: '1260-01' },
  { name: 'Office Building', depreciationRate: 2, costAccountCode: '1210-01' },
];

/** Entity account id for each default asset account code (those that exist) */
async function costAccountIds(entityId: string): Promise<Map<string, string>> {
  const accounts = await prisma.account.findMany({
    where: { entityId, code: { in: DEFAULT_ASSET_CATEGORIES.map((c) => c.costAccountCode) } },
    select: { id: true, code: true },
  });
  return new Map(accounts.map((a) => [a.code, a.id]));
}

/**
 * Link each default-named category that has no asset account yet to its default
 * one. Never overwrites an account an admin already chose, and leaves renamed or
 * custom categories alone. Returns how many were linked.
 */
async function linkDefaultCostAccounts(entityId: string): Promise<number> {
  const ids = await costAccountIds(entityId);
  let linked = 0;
  for (const def of DEFAULT_ASSET_CATEGORIES) {
    const accountId = ids.get(def.costAccountCode);
    if (!accountId) continue;
    const { count } = await prisma.assetCategory.updateMany({
      where: { entityId, name: def.name, costAccountId: null },
      data: { costAccountId: accountId },
    });
    linked += count;
  }
  return linked;
}

/**
 * Seeds the default asset categories for an entity. Only runs when the entity
 * has no asset categories yet — once an admin has any (including renamed
 * defaults), re-running never adds duplicates alongside them.
 */
async function seedDefaultAssetCategories(entityId: string, groupId: string) {
  const existing = await prisma.assetCategory.count({ where: { entityId } });
  if (existing > 0) {
    console.log(`  ↷ ${existing} asset categories already exist, skipping`);
    return;
  }

  const ids = await costAccountIds(entityId);
  const { count } = await prisma.assetCategory.createMany({
    data: DEFAULT_ASSET_CATEGORIES.map(({ costAccountCode, ...c }) => ({
      ...c,
      costAccountId: ids.get(costAccountCode) ?? null,
      entityId,
      groupId,
    })),
    skipDuplicates: true,
  });
  console.log(`  ✓ Created ${count} default asset categories`);
}

export { seedDefaultAssetCategories, linkDefaultCostAccounts };
