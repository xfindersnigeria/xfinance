-- Subscription.tierName is a copy of the plan name that was never updated when a
-- plan was renamed. Bring existing rows back in line with their plan.
UPDATE "Subscription" s
SET "tierName" = t."name"
FROM "SubscriptionTier" t
WHERE s."subscriptionTierId" = t."id"
  AND s."tierName" IS DISTINCT FROM t."name";
