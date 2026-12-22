import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../prisma/generated/client';
import 'dotenv/config';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL as string });
const prisma = new PrismaClient({ adapter });

/**
 * Posting jobs used to stamp journals and ledger rows with the time they were posted instead of
 * the date of the transaction. This moves already-posted rows onto their document's own date
 * (the posting time stays in createdAt / the document's postedAt).
 *   npm run backfill:transaction-dates            -> shows what would change, changes nothing
 *   npm run backfill:transaction-dates -- --apply -> does it
 * Idempotent: rows already on the right date are left alone. Payroll is not touched.
 */
const SOURCES: { type: string; model: string; field: string }[] = [
  { type: 'Expense', model: 'expenses', field: 'date' },
  { type: 'Receipt', model: 'receipt', field: 'date' },
  { type: 'Invoice', model: 'invoice', field: 'invoiceDate' },
  { type: 'Bill', model: 'bills', field: 'billDate' },
  { type: 'PaymentReceived', model: 'paymentReceived', field: 'paidAt' },
  { type: 'PaymentMade', model: 'paymentMade', field: 'paymentDate' },
  { type: 'OpeningBalance', model: 'openingBalance', field: 'date' },
];

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(apply ? 'Applying date corrections...\n' : 'DRY RUN (add --apply to change anything)\n');
  let totalTx = 0;
  let totalJournals = 0;

  for (const src of SOURCES) {
    const txs: { id: string; date: Date; relatedEntityId: string | null; reference: string | null; entityId: string }[] =
      await (prisma as any).accountTransaction.findMany({
        where: { relatedEntityType: src.type, relatedEntityId: { not: null } },
        select: { id: true, date: true, relatedEntityId: true, reference: true, entityId: true },
      });
    if (!txs.length) continue;

    const ids = [...new Set(txs.map((t) => t.relatedEntityId as string))];
    const docs: any[] = await (prisma as any)[src.model].findMany({
      where: { id: { in: ids } },
      select: { id: true, [src.field]: true },
    });
    const docDate = new Map<string, Date>(docs.map((d) => [d.id, d[src.field] as Date]));

    let changedTx = 0;
    const journalDate = new Map<string, { entityId: string; date: Date }>();
    for (const t of txs) {
      const want = docDate.get(t.relatedEntityId as string);
      if (!want || Number.isNaN(want.getTime())) continue;
      if (t.reference) journalDate.set(`${t.entityId}|${t.reference}`, { entityId: t.entityId, date: want });
      if (t.date.getTime() === want.getTime()) continue;
      changedTx++;
      if (apply) await (prisma as any).accountTransaction.update({ where: { id: t.id }, data: { date: want } });
    }

    let changedJournals = 0;
    for (const [key, v] of journalDate) {
      const reference = key.split('|')[1];
      const journals: { id: string; date: Date }[] = await prisma.journal.findMany({
        where: { entityId: v.entityId, reference },
        select: { id: true, date: true },
      });
      for (const j of journals) {
        if (j.date.getTime() === v.date.getTime()) continue;
        changedJournals++;
        if (apply) await prisma.journal.update({ where: { id: j.id }, data: { date: v.date } });
      }
    }
    console.log(`${src.type}: ${changedTx} ledger row(s), ${changedJournals} journal(s) ${apply ? 'corrected' : 'to correct'}`);
    totalTx += changedTx;
    totalJournals += changedJournals;
  }
  console.log(`\nTotal: ${totalTx} ledger rows, ${totalJournals} journals ${apply ? 'corrected' : 'would change'}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
