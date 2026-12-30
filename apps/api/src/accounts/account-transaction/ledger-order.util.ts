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

export interface LedgerStatementRow {
  id: string;
  date: string; // YYYY-MM-DD
  reference: string | null;
  description: string;
  debit: number;
  credit: number;
  balance: number;
}

/**
 * An account's ledger between two dates, oldest first, as a statement: what the account held when
 * the period began, every row with its running balance (same ordering and arithmetic as the lists),
 * and what it held at the end. `from` / `to` are inclusive calendar days (YYYY-MM-DD); either may be
 * left out for "from the beginning" / "to today".
 */
export async function ledgerStatement(
  prisma: any,
  accountId: string,
  entityId: string,
  from?: string,
  to?: string,
): Promise<{
  account: { id: string; name: string; code: string | null; type: string | null };
  from: string | null;
  to: string | null;
  openingBalance: number;
  closingBalance: number;
  totalDebit: number;
  totalCredit: number;
  rows: LedgerStatementRow[];
}> {
  const account = await prisma.account.findUnique({
    where: { id: accountId },
    select: { id: true, name: true, code: true, subCategory: { select: { category: { select: { type: { select: { name: true } } } } } } },
  });
  const typeName: string | null = account?.subCategory?.category?.type?.name ?? null;
  const debitNormal = typeName === 'Assets' || typeName === 'Expenses';

  const rows: { id: string; date: Date; createdAt: Date; debitAmount: number; creditAmount: number; description: string | null; reference: string | null }[] =
    await prisma.accountTransaction.findMany({
      where: { accountId, entityId },
      select: { id: true, date: true, createdAt: true, debitAmount: true, creditAmount: true, description: true, reference: true },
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

  const day = (d: Date) => d.toISOString().slice(0, 10);
  let balance = 0;
  let opening = 0;
  let totalDebit = 0;
  let totalCredit = 0;
  const out: LedgerStatementRow[] = [];
  for (const r of withDelta) {
    const d = day(r.date);
    balance = round2(balance + r.delta);
    if (from && d < from) {
      opening = balance;
      continue;
    }
    if (to && d > to) continue;
    totalDebit = round2(totalDebit + r.debitAmount);
    totalCredit = round2(totalCredit + r.creditAmount);
    out.push({
      id: r.id,
      date: d,
      reference: r.reference ?? null,
      description: r.description ?? '',
      debit: r.debitAmount,
      credit: r.creditAmount,
      balance,
    });
  }
  return {
    account: { id: account?.id ?? accountId, name: account?.name ?? '', code: account?.code ?? null, type: typeName },
    from: from ?? null,
    to: to ?? null,
    openingBalance: opening,
    closingBalance: out.length ? out[out.length - 1].balance : opening,
    totalDebit,
    totalCredit,
    rows: out,
  };
}
