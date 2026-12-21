-- Asaas invoice link of a charge, so a past-due trainer can open it and pay; null for rows stored before this column.
ALTER TABLE "platform_subscription_payments"
  ADD COLUMN "invoice_url" TEXT;
