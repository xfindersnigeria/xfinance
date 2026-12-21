import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../prisma/generated/client';
import 'dotenv/config';
import { seedDefaultChartOfAccounts } from './seed-account-chart';
import { seedDefaultEntityAccounts } from './seed-entity-accounts';
import { linkDefaultCostAccounts } from './seed-asset-categories';

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL as string,
});

const prisma = new PrismaClient({ adapter });

/**
 * Sets up the ledger side of fixed assets on existing data:
 *   1. adds the new "Office Equipment & Computers" (1260) account to every
 *      group's chart and every entity (the chart had no account for it);
 *   2. links each default-named asset category to its default Fixed Assets
 *      account (Motor vehicle → 1230, Plant & Machinery → 1220, Furniture &
 *      Fittings → 1240, Office Equipment → 1260, Office Building → 1210).
 * Categories an admin already linked, renamed or created are left alone.
 *   npm run backfill:asset-accounts   (from apps/api/)
 * Safe to re-run. Run AFTER backfill:asset-categories on an old deployment.
 */
async function main() {
  try {
    console.log('🌱 Backfilling fixed-asset accounts...\n');

    const groups = await prisma.group.findMany({
      select: { id: true, name: true, entities: { select: { id: true, name: true } } },
    });

    for (const group of groups) {
      console.log(`— Group: ${group.name} (${group.id})`);
      await seedDefaultChartOfAccounts(group.id);

      for (const entity of group.entities) {
        console.log(`  — Entity: ${entity.name} (${entity.id})`);
        await seedDefaultEntityAccounts(entity.id, group.id);
        const linked = await linkDefaultCostAccounts(entity.id);
        console.log(`    ✓ Linked ${linked} asset categor${linked === 1 ? 'y' : 'ies'} to an asset account`);
      }
    }

    console.log('\n✅ Backfill completed successfully');
  } catch (error) {
    console.error('❌ Backfill failed:', error);
    process.exit(1);
  } finally {
    await prisma.$disconnect();
  }
}

main();
