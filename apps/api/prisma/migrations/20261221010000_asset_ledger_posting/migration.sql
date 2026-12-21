-- AlterTable
ALTER TABLE "Asset" ADD COLUMN     "journalId" TEXT,
ADD COLUMN     "postedAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "AssetCategory" ADD COLUMN     "costAccountId" TEXT;

-- AlterTable
ALTER TABLE "Entity" ADD COLUMN     "autoPostDepreciation" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "AssetDepreciationRun" (
    "id" TEXT NOT NULL,
    "entityId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "periodYear" INTEGER NOT NULL,
    "periodMonth" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "journalId" TEXT,
    "breakdown" JSONB NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AssetDepreciationRun_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AssetDepreciationRun_groupId_idx" ON "AssetDepreciationRun"("groupId");

-- CreateIndex
CREATE UNIQUE INDEX "AssetDepreciationRun_entityId_periodYear_periodMonth_key" ON "AssetDepreciationRun"("entityId", "periodYear", "periodMonth");

-- AddForeignKey
ALTER TABLE "AssetDepreciationRun" ADD CONSTRAINT "AssetDepreciationRun_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "Entity"("id") ON DELETE CASCADE ON UPDATE CASCADE;
