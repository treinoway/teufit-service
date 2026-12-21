-- CreateEnum
CREATE TYPE "PlatformBillingCycle" AS ENUM ('MONTHLY', 'YEARLY');

-- Billing state of a platform subscription: cycle, price per cycle, founder price, scheduled tier change and the customer's tax id.
ALTER TABLE "platform_subscriptions"
  ADD COLUMN "billing_cycle" "PlatformBillingCycle",
  ADD COLUMN "price_amount" DECIMAL(10,2),
  ADD COLUMN "founder_pricing" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "founder_eligible_until" TIMESTAMP(3),
  ADD COLUMN "pending_tier" "PlatformPlanTier",
  ADD COLUMN "cpf_cnpj" TEXT;

-- One row per billing email already sent to a trainer (idempotency of the platform-billing job).
CREATE TABLE "platform_billing_notifications" (
    "id" UUID NOT NULL,
    "trainer_id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "reference" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_billing_notifications_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_billing_notifications_trainer_id_event_reference_key" ON "platform_billing_notifications"("trainer_id", "event", "reference");

-- AddForeignKey
ALTER TABLE "platform_billing_notifications" ADD CONSTRAINT "platform_billing_notifications_trainer_id_fkey" FOREIGN KEY ("trainer_id") REFERENCES "trainers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
