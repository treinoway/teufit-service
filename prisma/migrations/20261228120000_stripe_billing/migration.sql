-- Stripe replaces Asaas as the payment provider of the trainer platform subscription. Additive only: the Asaas columns stay.
ALTER TABLE "platform_subscriptions"
  ADD COLUMN "stripe_customer_id" TEXT,
  ADD COLUMN "stripe_subscription_id" TEXT,
  ADD COLUMN "stripe_checkout_session_id" TEXT,
  ADD COLUMN "stripe_pending_invoice_id" TEXT;

CREATE UNIQUE INDEX "platform_subscriptions_stripe_subscription_id_key" ON "platform_subscriptions"("stripe_subscription_id");
CREATE INDEX "platform_subscriptions_stripe_checkout_session_id_idx" ON "platform_subscriptions"("stripe_checkout_session_id");

ALTER TABLE "platform_subscription_payments"
  ADD COLUMN "stripe_invoice_id" TEXT,
  ADD COLUMN "stripe_payment_intent_id" TEXT;

CREATE UNIQUE INDEX "platform_subscription_payments_stripe_invoice_id_key" ON "platform_subscription_payments"("stripe_invoice_id");
CREATE INDEX "platform_subscription_payments_stripe_payment_intent_id_idx" ON "platform_subscription_payments"("stripe_payment_intent_id");

-- Stripe events already applied, written in the transaction that applies each one.
CREATE TABLE "stripe_webhook_events" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "processed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

  CONSTRAINT "stripe_webhook_events_pkey" PRIMARY KEY ("id")
);
