-- Soft delete for entities: hidden everywhere, data kept, restorable
ALTER TABLE "Entity" ADD COLUMN "deletedAt" TIMESTAMP(3),
ADD COLUMN "deletedById" TEXT;

CREATE INDEX "Entity_groupId_deletedAt_idx" ON "Entity"("groupId", "deletedAt");
