-- An expense whose posted journal was reversed is kept (audit) but marked Reversed
ALTER TYPE "ExpenseStatus" ADD VALUE IF NOT EXISTS 'reversed';

ALTER TABLE "Expenses" ADD COLUMN "reversedAt" TIMESTAMP(3);
ALTER TABLE "Expenses" ADD COLUMN "reversalReason" TEXT;
