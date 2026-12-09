-- Pro and Platinum merge into Pro: every subscription naming PLATINUM in a tier column moves to PRO (price, Asaas link,
-- status and period are kept), and banners aimed at PLATINUM target PRO instead (once, keeping the order of the list).
-- The PLATINUM value stays in the PlatformPlanTier enum (API contract: enum values are never removed). Idempotent.
UPDATE "platform_subscriptions" SET "tier" = 'PRO' WHERE "tier" = 'PLATINUM';
UPDATE "platform_subscriptions" SET "pending_tier" = 'PRO' WHERE "pending_tier" = 'PLATINUM';
UPDATE "platform_subscriptions" SET "upgraded_from_tier" = 'PRO' WHERE "upgraded_from_tier" = 'PLATINUM';

UPDATE "app_banners"
SET "plan_tiers" = ARRAY(
  SELECT replaced.tier
  FROM unnest(array_replace("plan_tiers", 'PLATINUM'::"PlatformPlanTier", 'PRO'::"PlatformPlanTier")) WITH ORDINALITY AS replaced(tier, position)
  GROUP BY replaced.tier
  ORDER BY min(replaced.position)
)
WHERE 'PLATINUM'::"PlatformPlanTier" = ANY("plan_tiers");
