-- Memory of the paid upgrades of the current period: the tier and price the plan had before the first one, and the Asaas ids
-- of every charge that paid for them, so a refund or chargeback of any of those charges puts the plan back on the previous tier
-- and price. Tier and price null and the id list empty when there is no upgrade to undo.
ALTER TABLE "platform_subscriptions"
  ADD COLUMN "upgraded_from_tier" "PlatformPlanTier",
  ADD COLUMN "upgraded_from_price" DECIMAL(10,2),
  ADD COLUMN "upgrade_payment_ids" TEXT[] NOT NULL DEFAULT '{}';
