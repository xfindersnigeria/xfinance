-- Opening balances keep kobo (statements open at e.g. 3,031,094.85, which was being rounded to 3,031,095)
ALTER TABLE "OpeningBalance"
  ALTER COLUMN "totalCredit" SET DATA TYPE DOUBLE PRECISION,
  ALTER COLUMN "totalDebit" SET DATA TYPE DOUBLE PRECISION,
  ALTER COLUMN "difference" SET DATA TYPE DOUBLE PRECISION;
ALTER TABLE "OpeningBalanceItem"
  ALTER COLUMN "debit" SET DATA TYPE DOUBLE PRECISION,
  ALTER COLUMN "credit" SET DATA TYPE DOUBLE PRECISION;
