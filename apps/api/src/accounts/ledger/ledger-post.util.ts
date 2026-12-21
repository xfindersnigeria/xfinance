/**
 * The single place that turns a Journal's lines into ledger movements: it
 * updates each account's cached balance and writes the AccountTransaction audit
 * rows. Used by manual journals, asset purchases and depreciation runs.
 *
 * Posting rules (same convention as the rest of the app):
 *   Assets / Expenses              → debit increases the balance
 *   Liabilities / Equity / Revenue → credit increases the balance
 *
 * Must be called inside a Prisma transaction so the journal, its balances and
 * its audit rows commit (or fail) together.
 */
import { BadRequestException } from '@nestjs/common';

export interface PostableJournal {
  id: string;
  reference: string;
  date: Date;
  entityId: string;
  groupId: string;
  lines: Array<{
    accountId: string;
    description?: string;
    debit?: number;
    credit?: number;
  }>;
}

/**
 * Post a journal to the ledger. Idempotent: returns false (and posts nothing)
 * if this journal has already been posted, so retries and duplicate jobs are
 * harmless. Balances are changed with atomic increments, never by writing back
 * a previously-read value, so concurrent postings cannot overwrite each other.
 */
export async function postJournalToLedger(
  tx: any,
  journal: PostableJournal,
): Promise<boolean> {
  const alreadyPosted = await tx.accountTransaction.count({
    where: {
      relatedEntityId: journal.id,
      relatedEntityType: 'Journal',
      type: 'JOURNAL_ENTRY',
    },
  });
  if (alreadyPosted > 0) return false;

  const totalDebit = journal.lines.reduce((s, l) => s + (l.debit || 0), 0);
  const totalCredit = journal.lines.reduce((s, l) => s + (l.credit || 0), 0);
  if (Math.abs(totalDebit - totalCredit) > 0.001) {
    throw new BadRequestException(
      `Journal ${journal.reference} is not balanced (debit ${totalDebit} ≠ credit ${totalCredit})`,
    );
  }

  for (const line of journal.lines) {
    const account = await tx.account.findFirst({
      where: { id: line.accountId, entityId: journal.entityId },
      select: {
        id: true,
        code: true,
        name: true,
        subCategory: {
          select: { category: { select: { type: { select: { name: true } } } } },
        },
      },
    });
    if (!account) {
      // Never post half a journal
      throw new BadRequestException(
        `Account ${line.accountId} not found for journal ${journal.reference}`,
      );
    }

    const typeName: string | undefined = account.subCategory?.category?.type?.name;
    const isDebitNormal = typeName === 'Assets' || typeName === 'Expenses';
    const debit = line.debit || 0;
    const credit = line.credit || 0;
    const change = isDebitNormal ? debit - credit : credit - debit;

    const { balance } = await tx.account.update({
      where: { id: account.id },
      data: { balance: { increment: change } },
      select: { balance: true },
    });

    await tx.accountTransaction.create({
      data: {
        // On the journal's own date so backdated entries land in the right period
        date: journal.date,
        description: `Journal entry posted - ${line.description || 'Manual journal'}`,
        reference: journal.reference,
        type: 'JOURNAL_ENTRY',
        status: 'Success',
        accountId: account.id,
        debitAmount: debit,
        creditAmount: credit,
        runningBalance: balance,
        entityId: journal.entityId,
        groupId: journal.groupId,
        relatedEntityId: journal.id,
        relatedEntityType: 'Journal',
        metadata: {
          journalReference: journal.reference,
          accountCode: account.code,
          accountName: account.name,
        },
      },
    });
  }
  return true;
}
