-- AlterTable: a group can be exempt from billing (legacy customers); expiry and checkout skip it
ALTER TABLE "Subscription" ADD COLUMN "billingExempt" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable: non-public plans (e.g. Legacy) are hidden from signup and the plan pages
ALTER TABLE "SubscriptionTier" ADD COLUMN "isPublic" BOOLEAN NOT NULL DEFAULT true;
