/**
 * Platform Reactivate Service
 *
 * Takes back a cancellation scheduled for the end of the period while the plan still runs: nothing is charged now and the
 * renewal goes back to its normal date and amount. Receives prisma and the Stripe client (DI).
 */

import { PLATFORM_PLAN_ERRORS, PLATFORM_SUBSCRIPTION_STATUSES } from '../constants/platform-plan.js';
import { LIVE_STRIPE_SUBSCRIPTION_STATUSES, STRIPE_INVOICE_STATUSES } from '../constants/stripe-billing.js';
import { callStripe } from '../billing/stripe-client.js';
import { WITH_LATEST_INVOICE_PAYMENTS, readSubscriptionTerms } from '../billing/stripe-objects.js';
import { adoptPayingCardQuietly, readRenewalCard } from './platform-default-card-service.js';
import { stillOnPaidSubscription } from './platform-refund-service.js';
import { rollBackCancelAtPeriodEnd } from './platform-subscription-service.js';
import {
  assertHasPaidSubscription,
  assertStripeSubscription,
  planChangedConflict,
  planError,
  requireActiveSubscription,
} from './platform-plan-shared.js';

// Blocks the reactivation of a plan that is not active or whose paid period is over.
function assertStillRunning({ status, currentPeriodEnd }, now) {
  if (status === PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE && currentPeriodEnd && currentPeriodEnd > now) return;
  throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'This plan can no longer be reactivated.');
}

// Whether Stripe still bills the subscription.
function isLive(stripeSubscription) {
  return LIVE_STRIPE_SUBSCRIPTION_STATUSES.includes(stripeSubscription.status);
}

// Takes the scheduled cancellation back at Stripe and answers the subscription.
function keepAtStripe(stripe, stripeSubscriptionId) {
  return callStripe(() => stripe.subscriptions.update(stripeSubscriptionId, { cancel_at_period_end: false, ...WITH_LATEST_INVOICE_PAYMENTS }));
}

// Makes Stripe renew the subscription; `changed` tells whether this call wrote there (a row not cancelled is only read, unless Stripe still holds a cancellation).
async function resumeAtStripe(stripe, { stripeSubscriptionId, cancelAtPeriodEnd }) {
  if (cancelAtPeriodEnd) return { stripeSubscription: await keepAtStripe(stripe, stripeSubscriptionId), changed: true };
  const stripeSubscription = await callStripe(() => stripe.subscriptions.retrieve(stripeSubscriptionId, WITH_LATEST_INVOICE_PAYMENTS));
  if (!stripeSubscription.cancel_at_period_end || !isLive(stripeSubscription)) return { stripeSubscription, changed: false };
  return { stripeSubscription: await keepAtStripe(stripe, stripeSubscriptionId), changed: true };
}

// Marks the row as not cancelled while it still holds the subscription and tier read (the webhook may have done it first).
async function markNotCancelled(prisma, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { ...stillOnPaidSubscription(subscription), tier: subscription.tier },
    data: { cancelAtPeriodEnd: false },
  });
  return count > 0;
}

// Makes the card that paid the latest invoice the default, then reads the card the renewal will be charged on.
async function settleRenewalCard(stripe, { stripeSubscription, trainerId, nextChargeAt }, logger) {
  const invoice = stripeSubscription.latest_invoice;
  if (invoice?.status === STRIPE_INVOICE_STATUSES.PAID) await adoptPayingCardQuietly(stripe, { invoice, stripeSubscription, trainerId }, logger);
  return readRenewalCard(stripe, { stripeSubscription, trainerId, nextChargeAt }, logger);
}

/**
 * Undoes a scheduled cancellation while the plan still runs, at Stripe first and then on the row; a plan not cancelled answers the same.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} trainerId
 * @param {object} logger
 * @param {Date} [now]
 * @returns {Promise<{ cancelAtPeriodEnd: boolean, nextChargeAt: string, nextChargeAmount: number, cardStatus: string, card: { brand: string, last4: string } | null }>}
 *   throws 409 when there is no running Stripe plan or it changed meanwhile, 502 when Stripe fails
 */
export async function reactivatePlan(prisma, stripe, trainerId, logger, now = new Date()) {
  const subscription = await requireActiveSubscription(prisma, trainerId);
  assertHasPaidSubscription(subscription);
  assertStripeSubscription(subscription);
  assertStillRunning(subscription, now);
  const { stripeSubscription, changed } = await resumeAtStripe(stripe, subscription);
  if (!isLive(stripeSubscription) || !(await markNotCancelled(prisma, subscription))) {
    if (changed) await rollBackCancelAtPeriodEnd(stripe, subscription, true, logger);
    throw planChangedConflict();
  }
  const terms = readSubscriptionTerms(stripeSubscription);
  const nextChargeAt = terms?.periodEnd ?? subscription.currentPeriodEnd;
  const renewalCard = await settleRenewalCard(stripe, { stripeSubscription, trainerId, nextChargeAt }, logger);
  return {
    cancelAtPeriodEnd: false,
    nextChargeAt: nextChargeAt.toISOString(),
    nextChargeAmount: terms?.amount ?? Number(subscription.priceAmount),
    ...renewalCard,
  };
}
