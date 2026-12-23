-- Payments keep kobo: a bank statement line settling an invoice or bill is e.g. 1,250.40
ALTER TABLE "PaymentReceived" ALTER COLUMN "amount" SET DATA TYPE DOUBLE PRECISION;
ALTER TABLE "PaymentMade" ALTER COLUMN "amount" SET DATA TYPE DOUBLE PRECISION;
