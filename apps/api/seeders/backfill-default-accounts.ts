import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../prisma/generated/client';
import 'dotenv/config';
import { seedDefaultEntityAccounts } from './seed-entity-accounts';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL as string });
const prisma = new PrismaClient({ adapter });

/**
 * Adds the default `<subcategory>-01` accounts an entity is missing (2110-01 Accounts Payable,
 * 3140-01 Opening Balance, 4120-01 Service Revenue, ...). Entities created while the standard-accounts
 * seeder made the default seeder skip whole subcategories lack them.
 *
 * Deliberately TARGETED: an older entity may have renamed or removed a default account on purpose, so
 * nothing runs unless you name the entities.
 *
 *   npm run backfill:default-accounts -- --entity <id|name> [--entity <id|name> ...]            preview
 *   npm run backfill:default-accounts -- --created-after 2026-09-18                             preview
 *   ... add --apply to create the accounts.
 *
 * Idempotent: an account is only created when neither the code nor the name already exists.
 */
async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const names: string[] = [];
  let after: Date | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--entity') names.push(args[i + 1]);
    if (args[i] === '--created-after') after = new Date(args[i + 1]);
  }
  if (!names.length && !after) {
    console.error('Name the entities: --entity <id|name> (repeatable) or --created-after <date>. Nothing was changed.');
    process.exit(1);
  }

  const entities = await prisma.entity.findMany({
    where: {
      OR: [
        ...(names.length ? [{ id: { in: names } }, { name: { in: names.map((n) => n.trim()), mode: 'insensitive' as const } }] : []),
        ...(after ? [{ createdAt: { gte: after } }] : []),
      ],
    },
    select: { id: true, name: true, groupId: true },
  });
  console.log(`${entities.length} entities selected${apply ? '' : ' (preview — add --apply to create)'}\n`);

  try {
    for (const e of entities) {
      const subs = await prisma.accountSubCategory.findMany({ where: { category: { groupId: e.groupId } }, orderBy: { code: 'asc' } });
      const missing: string[] = [];
      for (const sc of subs) {
        const has = await prisma.account.findFirst({
          where: { entityId: e.id, OR: [{ code: `${sc.code}-01` }, { subCategoryId: sc.id, name: sc.name }] },
          select: { id: true },
        });
        if (!has) missing.push(`${sc.code}-01 ${sc.name}`);
      }
      console.log(`— ${e.name.trim()} (${e.id}): ${missing.length} missing${missing.length ? `\n    ${missing.join('\n    ')}` : ''}`);
      if (apply && missing.length) await seedDefaultEntityAccounts(e.id, e.groupId);
    }
    console.log(apply ? '\n✅ Done' : '\nPreview only.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error('❌ Failed:', e);
  process.exit(1);
});
