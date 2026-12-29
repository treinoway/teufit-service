/**
 * Platform Pending Upgrade Service
 *
 * Reads from Stripe the open invoice a pending upgrade waits for, so the trainer sees what is due and where to pay it.
 */

import { fromCents, fromUnix } from '../billing/stripe-objects.js';
import { PLATFORM_BILLING_LOG_EVENTS } from '../constants/platform-plan.js';
import { STRIPE_INVOICE_STATUSES } from '../constants/stripe-billing.js';

const WITH_LATEST_INVOICE = Object.freeze({ expand: ['latest_invoice'] });
// Request options of a read the plan page waits for: a short timeout and no retries.
const PAGE_READ_OPTIONS = Object.freeze({ timeout: 5000, maxNetworkRetries: 0 });

/**
 * Reads the open invoice of a pending upgrade.
 * @param {object | null} stripe - Stripe client, or null when no key is configured
 * @param {object | null} subscription - platform subscription row
 * @param {object} logger
 * @returns {Promise<{ amount: number, invoiceUrl: string | null, expiresAt: string | null } | null>} null when nothing is due;
 *   never throws: a Stripe failure is logged and answers null
 */
export async function getPendingUpgradePayment(stripe, subscription, logger) {
  if (!stripe || !subscription?.stripePendingInvoiceId || !subscription.stripeSubscriptionId) return null;
  try {
    const { latest_invoice: invoice, pending_update: pendingUpdate } = await stripe.subscriptions.retrieve(
      subscription.stripeSubscriptionId,
      WITH_LATEST_INVOICE,
      PAGE_READ_OPTIONS,
    );
    if (invoice?.id !== subscription.stripePendingInvoiceId || invoice.status !== STRIPE_INVOICE_STATUSES.OPEN) return null;
    return {
      amount: fromCents(invoice.amount_remaining),
      invoiceUrl: invoice.hosted_invoice_url ?? null,
      expiresAt: fromUnix(pendingUpdate?.expires_at)?.toISOString() ?? null,
    };
  } catch (err) {
    logger.warn(
      { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.PENDING_UPGRADE_NOT_READ, trainerId: subscription.trainerId },
      '[platform-billing] could not read the open invoice of a pending upgrade; the plan is answered without it',
    );
    return null;
  }
}
