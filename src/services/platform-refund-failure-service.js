/**
 * Platform Refund Failure Service
 *
 * What happens when the bank returns a refund Stripe had accepted: the money is back in the Stripe balance, so the payment
 * counts as paid again and the team is alerted to pay the customer back by hand. The plan is not given back.
 *
 * The Prisma transaction, the Stripe client, the logger and the Rollbar client are passed in (DI).
 */

import * as Sentry from '@sentry/node';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS } from '../constants/platform-plan.js';
import { STRIPE_REFUND_STATUSES } from '../constants/stripe-billing.js';
import { callStripe } from '../billing/stripe-client.js';
import { idOf } from '../billing/stripe-objects.js';

const REFUND_LIST_LIMIT = 100;
const RETURNED_REFUND_STATUSES = Object.freeze([STRIPE_REFUND_STATUSES.FAILED, STRIPE_REFUND_STATUSES.CANCELED]);
const RETURNED_REFUND_MESSAGE = '[platform-billing] refund returned by the bank; the money is back in the Stripe balance and the customer must be paid back by hand';

// Whether the money of a refund did not reach the customer.
function isReturned(refund) {
  return RETURNED_REFUND_STATUSES.includes(refund.status);
}

// Whether the refunds that still stand give the whole charge back.
function isFullyRefunded(charge, refunds) {
  const refundedAmount = refunds.filter((refund) => !isReturned(refund)).reduce((total, refund) => total + refund.amount, 0);
  return refundedAmount >= charge.amount;
}

/**
 * Reads the refund Stripe holds now and its charge.
 * @param {object} stripe - Stripe client
 * @param {string} refundId
 * @returns {Promise<{ refund: object, charge: object } | null>} null when the refund did not fail or other refunds cover the
 *   whole charge; throws 502 when Stripe cannot be read
 */
export async function readReturnedRefund(stripe, refundId) {
  const refund = await callStripe(() => stripe.refunds.retrieve(refundId));
  if (!isReturned(refund)) return null;
  const chargeId = idOf(refund.charge);
  const charge = await callStripe(() => stripe.charges.retrieve(chargeId));
  const refunds = await callStripe(() => stripe.refunds.list({ charge: chargeId, limit: REFUND_LIST_LIMIT }));
  return isFullyRefunded(charge, refunds.data) ? null : { refund, charge };
}

// Puts a payment back to CONFIRMED, only while it is REFUNDED.
export async function restoreReturnedPayment(tx, payment) {
  await tx.platformSubscriptionPayment.updateMany({
    where: { id: payment.id, status: ASAAS_PAYMENT_STATUSES.REFUNDED },
    data: { status: ASAAS_PAYMENT_STATUSES.CONFIRMED },
  });
}

// Rollbar fingerprint of a returned refund: one item per refund, so each one notifies instead of joining an older item.
function refundFingerprint(event, refund) {
  return `${event}:${refund.id}`;
}

/**
 * Alerts the team, in the logs, in Sentry and in Rollbar, that a customer must be paid back by hand.
 * @param {{ logger: object, rollbar?: object | null }} reporters - rollbar is null when it is not configured
 * @param {{ stripeEventId: string, refund: object, charge: object, payment: object | null }} returned
 */
export function reportReturnedRefund({ logger, rollbar }, { stripeEventId, refund, charge, payment }) {
  const event = PLATFORM_BILLING_LOG_EVENTS.REFUND_FAILED;
  const context = {
    event,
    stripeEventId,
    refundId: refund.id,
    chargeId: charge.id,
    paymentIntentId: idOf(charge.payment_intent),
    paymentId: payment?.id ?? null,
    failureReason: refund.failure_reason ?? null,
  };
  logger.error(context, RETURNED_REFUND_MESSAGE);
  Sentry.captureMessage(RETURNED_REFUND_MESSAGE, { level: 'error', tags: { event }, extra: context });
  rollbar?.error(RETURNED_REFUND_MESSAGE, { ...context, fingerprint: refundFingerprint(event, refund) });
}
