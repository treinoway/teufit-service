-- Asaas id of the prorated charge of a pending upgrade, so the charge can be deleted when the upgrade is cancelled.
ALTER TABLE "platform_subscriptions"
  ADD COLUMN "pending_upgrade_payment_id" TEXT;
