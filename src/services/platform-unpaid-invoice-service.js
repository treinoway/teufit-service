import { ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS } from '../constants/platform-plan.js';
import { STRIPE_INVOICE_STATUSES } from '../constants/stripe-billing.js';
import { UNPAID_STATUSES } from './platform-payment-records.js';

// Most invoices Stripe lists in one page; an ended subscription holds far fewer open ones.
const OPEN_INVOICES_LIMIT = 100;

// Logs an unpaid invoice (or the whole list, with no invoiceId) that has to be checked by hand.
function reportNotVoided(logger, err, context) {
  logger.error(
    { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.INVOICE_NOT_VOIDED, ...context },
    '[platform-billing] could not void an unpaid invoice of an ended subscription or update its stored charge; check it in the Stripe Dashboard by hand',
  );
}

// Voids one open invoice at Stripe, then marks its stored charge FAILED with no payment link (a paid or refunded charge stays as is).
async function voidUnpaidInvoice(prisma, stripe, invoiceId) {
  await stripe.invoices.voidInvoice(invoiceId);
  await prisma.platformSubscriptionPayment.updateMany({
    where: { stripeInvoiceId: invoiceId, status: { in: [...UNPAID_STATUSES] } },
    data: { status: ASAAS_PAYMENT_STATUSES.FAILED, invoiceUrl: null },
  });
}

/**
 * Voids the open invoices of an ended Stripe subscription, so a late payment is not taken for a plan that is gone.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} stripeSubscriptionId
 * @param {object} logger
 * @returns {Promise<void>} never throws: each failure is logged with its ids and does not stop the other invoices
 */
export async function voidUnpaidInvoicesQuietly(prisma, stripe, stripeSubscriptionId, logger) {
  try {
    const { data: openInvoices } = await stripe.invoices.list({
      subscription: stripeSubscriptionId,
      status: STRIPE_INVOICE_STATUSES.OPEN,
      limit: OPEN_INVOICES_LIMIT,
    });
    for (const { id: invoiceId } of openInvoices) {
      await voidUnpaidInvoice(prisma, stripe, invoiceId).catch((err) => reportNotVoided(logger, err, { stripeSubscriptionId, invoiceId }));
    }
  } catch (err) {
    reportNotVoided(logger, err, { stripeSubscriptionId });
  }
}
