-- AlterTable: freeze one group's writes (used during a move to its own server)
ALTER TABLE "Group" ADD COLUMN "readOnly" BOOLEAN NOT NULL DEFAULT false;
