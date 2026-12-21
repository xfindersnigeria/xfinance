-- AlterEnum
ALTER TYPE "JournalStatus" ADD VALUE 'Reversed';

-- AlterTable
ALTER TABLE "Journal" ADD COLUMN     "reversalOfId" TEXT,
ADD COLUMN     "reversalReason" TEXT,
ADD COLUMN     "reversedAt" TIMESTAMP(3);

-- CreateIndex
CREATE UNIQUE INDEX "Journal_reversalOfId_key" ON "Journal"("reversalOfId");
