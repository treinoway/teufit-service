-- Tier, billing cycle and upgrade flag of each charge, so the payments list describes a charge by what it paid for, not by the plan of today.
ALTER TABLE "platform_subscription_payments"
  ADD COLUMN "tier" "PlatformPlanTier",
  ADD COLUMN "billing_cycle" "PlatformBillingCycle",
  ADD COLUMN "is_upgrade" BOOLEAN NOT NULL DEFAULT false;
