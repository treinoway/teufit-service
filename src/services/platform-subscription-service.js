/**
 * Platform Subscription Service
 *
 * Entry points of the trainer's paid plan on Stripe: cancel (scheduled, refunded under the 7-day guarantee, or dropping an
 * open checkout or a BETA trial) and the Billing Portal. Checkout lives in platform-checkout-service, tier changes in
 * platform-tier-change-service. Every function receives prisma and the Stripe client (DI).
 */

import config from '../../config/index.js';
import { PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../constants/platform-plan.js';
import { STRIPE_RETURN_PATHS } from '../constants/stripe-billing.js';
import { callStripe, isStripeMissing, stripeFailure } from '../billing/stripe-client.js';
import { resolvePortalConfigurationId } from '../billing/stripe-portal.js';
import { resolveGuarantee } from './platform-plan-service.js';
import { NO_BILLING_TERMS, refundUnderGuarantee, stillOnPaidSubscription } from './platform-refund-service.js';
import { cancelPendingCheckout } from './platform-checkout-service.js';
import { NO_PENDING_CHANGE, releaseSettlingUpgradeClaim, voidPendingUpgradeInvoice } from './platform-tier-change-service.js';
import {
  assertHasPaidSubscription,
  assertStripeSubscription,
  planChangedConflict,
  planError,
  requireActiveSubscription,
} from './platform-plan-shared.js';

// Row data of a BETA plan whose trial subscription was cancelled: the bought plan and its link are gone, BETA stays.
export const NO_BOUGHT_PLAN = Object.freeze({
  ...NO_BILLING_TERMS,
  stripeSubscriptionId: null,
  checkoutPendingSince: null,
  pastDueSince: null,
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  founderPricing: false,
});

// Whether the row is a BETA plan whose Stripe subscription is the trial that starts the bought plan after the beta.
function isStripeTrial(subscription) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && Boolean(subscription.stripeSubscriptionId) && !subscription.checkoutPendingSince;
}

// Cancels a Stripe subscription now; one Stripe no longer knows counts as cancelled.
async function cancelStripeSubscriptionNow(stripe, stripeSubscriptionId) {
  try {
    await stripe.subscriptions.cancel(stripeSubscriptionId);
  } catch (error) {
    if (!isStripeMissing(error)) throw stripeFailure(error);
  }
}

// Cancels the trial of a BETA trainer who bought a plan during the beta: nothing was paid, the trainer stays BETA.
async function cancelTrial(prisma, stripe, subscription) {
  await cancelStripeSubscriptionNow(stripe, subscription.stripeSubscriptionId);
  await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, tier: PLATFORM_PLAN_TIERS.BETA, stripeSubscriptionId: subscription.stripeSubscriptionId },
    data: NO_BOUGHT_PLAN,
  });
  return { cancelAtPeriodEnd: false, refunded: false };
}

// Where clause of the pending change as read; after a voided upgrade invoice it also matches the row a webhook already cleared.
function pendingChangeAsRead({ pendingTier, stripePendingInvoiceId }) {
  const asRead = { pendingTier, stripePendingInvoiceId };
  if (!stripePendingInvoiceId) return asRead;
  return { OR: [asRead, { pendingTier: null, stripePendingInvoiceId: null }] };
}

// Marks the row cancelled at the end of the period while it still holds the subscription, tier and pending change read (a voided upgrade leaves it too).
async function markCancelledAtPeriodEnd(prisma, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { ...stillOnPaidSubscription(subscription), tier: subscription.tier, ...pendingChangeAsRead(subscription) },
    data: { cancelAtPeriodEnd: true, ...(subscription.stripePendingInvoiceId ? NO_PENDING_CHANGE : {}) },
  });
  return count > 0;
}

// Puts cancel_at_period_end back to its previous value at Stripe when the row could not follow, so both agree; a failure is logged for a check by hand.
export async function rollBackCancelAtPeriodEnd(stripe, { stripeSubscriptionId, trainerId }, previousValue, logger) {
  try {
    await stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: previousValue });
  } catch (err) {
    logger.error(
      { event: PLATFORM_BILLING_LOG_EVENTS.CANCEL_ROLLBACK_FAILED, errorType: err?.type ?? null, trainerId, stripeSubscriptionId },
      '[platform-billing] cancel_at_period_end not rolled back at Stripe; check the subscription in the Stripe Dashboard',
    );
  }
}

// Answer of a plan that ends with the period, with no refund.
const SCHEDULED_CANCELLATION = Object.freeze({ cancelAtPeriodEnd: true, refunded: false });

// Schedules the end of the plan at Stripe first (cancel_at_period_end), then on the row; when the row moved meanwhile Stripe is rolled back and it answers 409.
async function scheduleCancellation(prisma, stripe, subscription, logger) {
  // why: an earlier cancellation already stands at Stripe; scheduling it again could only end in a rollback that reverses it.
  if (subscription.cancelAtPeriodEnd) return { ...SCHEDULED_CANCELLATION };
  await callStripe(() => stripe.subscriptions.update(subscription.stripeSubscriptionId, { cancel_at_period_end: true }));
  if (await markCancelledAtPeriodEnd(prisma, subscription)) return { ...SCHEDULED_CANCELLATION };
  await rollBackCancelAtPeriodEnd(stripe, subscription, false, logger);
  throw planChangedConflict();
}

/**
 * Cancels the plan: drops an open checkout or a BETA trial, voids a pending upgrade invoice (an abandoned upgrade claim too), then refunds inside the 7-day guarantee or ends with the period.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} trainerId
 * @param {object} [logger]
 * @returns {Promise<{ cancelAtPeriodEnd: boolean, refunded: boolean }>}
 */
export async function cancelPlan(prisma, stripe, trainerId, logger = console) {
  const subscription = await requireActiveSubscription(prisma, trainerId);
  if (subscription.checkoutPendingSince) return cancelPendingCheckout(prisma, stripe, subscription);
  if (isStripeTrial(subscription)) return cancelTrial(prisma, stripe, subscription);
  assertHasPaidSubscription(subscription);
  assertStripeSubscription(subscription);
  const current = await releaseSettlingUpgradeClaim(prisma, stripe, subscription);
  if (current.stripePendingInvoiceId) await voidPendingUpgradeInvoice(stripe, current.stripePendingInvoiceId);
  const guarantee = await resolveGuarantee(prisma, current);
  if (guarantee.eligible) {
    await refundUnderGuarantee(prisma, stripe, { subscription: current, paymentRow: guarantee.payment }, logger);
    return { cancelAtPeriodEnd: false, refunded: true };
  }
  return scheduleCancellation(prisma, stripe, current, logger);
}

/**
 * Opens a Stripe Billing Portal session where the trainer updates the card and sees the invoices.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} trainerId
 * @returns {Promise<{ url: string }>} throws 409 resource.conflict when the trainer has no Stripe customer yet
 */
export async function createPortalSession(prisma, stripe, trainerId) {
  const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
  if (!subscription?.stripeCustomerId) {
    throw planError(PLATFORM_PLAN_ERRORS.NO_BILLING_CUSTOMER, 'There is no payment method to manage yet. Subscribe to a plan first.');
  }
  const configuration = await resolvePortalConfigurationId(stripe);
  const session = await callStripe(() =>
    stripe.billingPortal.sessions.create({
      customer: subscription.stripeCustomerId,
      return_url: `${config.web.baseUrl}${STRIPE_RETURN_PATHS.PORTAL}`,
      ...(configuration ? { configuration } : {}),
    }),
  );
  return { url: session.url };
}
