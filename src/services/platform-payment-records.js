import { ASAAS_BILLING_TYPES, ASAAS_PAYMENT_STATUSES } from '../constants/platform-plan.js';
import { fromCents, invoicePaidAt, invoicePaymentIntentId, invoicePeriodStart } from '../billing/stripe-objects.js';

// Statuses of a stored payment that was not paid yet.
export const UNPAID_STATUSES = Object.freeze([ASAAS_PAYMENT_STATUSES.PENDING, ASAAS_PAYMENT_STATUSES.OVERDUE]);

// Columns every payment row of a Stripe invoice carries: invoice, amount, card, due day and hosted page.
function invoiceColumns(platformSubscription, invoice, amountInCents) {
  return {
    subscriptionId: platformSubscription.id,
    stripeInvoiceId: invoice.id,
    amount: fromCents(amountInCents),
    billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    dueDate: invoicePeriodStart(invoice),
    invoiceUrl: invoice.hosted_invoice_url ?? null,
  };
}

/**
 * Records a paid invoice as one CONFIRMED card payment (unpaid rows turn CONFIRMED, a missing intent is filled, never cleared).
 * @param {object} prisma
 * @param {object} platformSubscription - the row the invoice belongs to
 * @param {object} invoice - the Stripe invoice, as Stripe holds it now
 * @param {{ tier: string | null, billingCycle: string | null, isUpgrade: boolean, now: Date }} terms - what the invoice paid for
 * @returns {Promise<void>}
 */
export async function recordPaidInvoice(prisma, platformSubscription, invoice, { tier, billingCycle, isUpgrade, now }) {
  const paymentIntentId = invoicePaymentIntentId(invoice);
  const intent = paymentIntentId ? { stripePaymentIntentId: paymentIntentId } : {};
  const paid = { status: ASAAS_PAYMENT_STATUSES.CONFIRMED, paidAt: invoicePaidAt(invoice, now), ...intent };
  await prisma.platformSubscriptionPayment.updateMany({
    where: { stripeInvoiceId: invoice.id, status: { in: [...UNPAID_STATUSES] } },
    data: paid,
  });
  if (paymentIntentId) {
    await prisma.platformSubscriptionPayment.updateMany({ where: { stripeInvoiceId: invoice.id, stripePaymentIntentId: null }, data: intent });
  }
  await prisma.platformSubscriptionPayment.upsert({
    where: { stripeInvoiceId: invoice.id },
    create: { ...invoiceColumns(platformSubscription, invoice, invoice.amount_paid), ...paid, tier, billingCycle, isUpgrade },
    update: {},
  });
}

/**
 * Records an unpaid renewal invoice as OVERDUE (with its hosted page, where the trainer can pay it); a row that exists is left as is.
 * @param {object} prisma
 * @param {object} platformSubscription - the row the invoice belongs to
 * @param {object} invoice - the Stripe invoice, as Stripe holds it now
 * @param {{ tier: string | null, billingCycle: string | null }} terms - what the invoice bills
 * @returns {Promise<void>}
 */
export async function recordOverdueInvoice(prisma, platformSubscription, invoice, { tier, billingCycle }) {
  await prisma.platformSubscriptionPayment.upsert({
    where: { stripeInvoiceId: invoice.id },
    create: { ...invoiceColumns(platformSubscription, invoice, invoice.amount_due), status: ASAAS_PAYMENT_STATUSES.OVERDUE, tier, billingCycle, isUpgrade: false },
    update: {},
  });
}
