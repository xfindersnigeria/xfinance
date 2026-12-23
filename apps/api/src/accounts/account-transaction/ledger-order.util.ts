import { round2 } from '../../lib/money.util';

/**
 * The running balance shown beside each ledger row.
 *
 * The balance stored on a row is whatever the account held at the moment that row was
 * posted. Posting jobs finish in any order (a bulk import posts a whole statement at once),
 * so the stored figure follows posting order, not date order, and a list sorted by date shows
 * a jumbled column. This computes the balance from the rows themselves in transaction-date
 * order, so it always reads like a bank statement.
 *
 * Same-day rows: money that raises the balance comes first (the order inside one day is not
 * recorded; the end-of-day balance is the same either way and this keeps it from dipping
 * below zero between rows), then posting time, then id for a stable order.
 *
 * Debits raise Assets / Expenses; credits raise Liabilities / Equity / Revenue.
 */
export async function orderedLedger(
  prisma: any,
  accountId: string,
  entityId: string,
): Promise<{ id: string; balance: number }[]> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { subCategory: { select: { category: { select: { type: { select: { name: true } } } } } } },
  });
  const typeName: string | undefined = account?.subCategory?.category?.type?.name;
  const debitNormal = typeName === 'Assets' || typeName === 'Expenses';

  const rows: { id: string; date: Date; createdAt: Date; debitAmount: number; creditAmount: number }[] =
    await prisma.accountTransaction.findMany({
      where: { accountId, entityId },
      select: { id: true, date: true, createdAt: true, debitAmount: true, creditAmount: true },
    });

  const withDelta = rows.map((r) => ({
    ...r,
    delta: debitNormal ? r.debitAmount - r.creditAmount : r.creditAmount - r.debitAmount,
  }));
  withDelta.sort(
    (a, b) =>
      a.date.getTime() - b.date.getTime() ||
      Number(b.delta > 0) - Number(a.delta > 0) ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      (a.id < b.id ? -1 : 1),
  );

  let balance = 0;
  const out = withDelta.map((r) => {
    balance = round2(balance + r.delta);
    return { id: r.id, balance };
  });
  return out.reverse(); // newest first, as the lists show them
}
