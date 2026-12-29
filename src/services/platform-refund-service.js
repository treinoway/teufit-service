/**
 * Platform Refund Service
 *
 * What a refunded or disputed platform payment takes away, shared by the Stripe webhook and by the cancellation inside the
 * 7-day guarantee: a paid tier of the current period falls to FREE, and a refunded upgrade charge puts the plan back on the
 * tier and price the period started on.
 *
 * All functions accept prisma first (DI); the Stripe client is passed in, never imported.
 */

import {
  ASAAS_PAYMENT_STATUSES,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_ERRORS,
  isPaidTier,
} from '../constants/platform-plan.js';
import { STRIPE_PRORATION } from '../constants/stripe-billing.js';
import { isStripeMissing } from '../billing/stripe-client.js';
import { resolvePlanPriceId } from '../billing/stripe-prices.js';
import { WITH_INVOICE_PAYMENTS, invoicePaymentIntentId, subscriptionItemOf } from '../billing/stripe-objects.js';
import { resolvePeriodStart } from '../helpers/platform-billing.js';
import { downgradeSubscriptionToFree, enforceStudentCapAfterDowngrade } from './platform-plan-service.js';
import { planChangedConflict, planError } from './platform-plan-shared.js';

const UTC_DAY_LENGTH = 10;

// Row data of a plan that is no longer billed: no cycle, no price, no pending change and no upgrade to undo.
export const NO_BILLING_TERMS = Object.freeze({
  billingCycle: null,
  priceAmount: null,
  pendingTier: null,
  pendingUpgradePaymentId: null,
  stripePendingInvoiceId: null,
  ...NO_UPGRADE_TO_UNDO,
});

// Formats an instant as its UTC day, so due dates and period starts compare by day.
function utcDay(date) {
  return new Date(date).toISOString().slice(0, UTC_DAY_LENGTH);
}

// Where clause of the row while it still holds the paid subscription that was read.
export function stillOnPaidSubscription(platformSubscription) {
  return {
    id: platformSubscription.id,
    stripeSubscriptionId: platformSubscription.stripeSubscriptionId ?? null,
    asaasSubscriptionId: platformSubscription.asaasSubscriptionId ?? null,
    checkoutPendingSince: null,
  };
}

/**
 * Cancels a Stripe subscription now (no proration); one Stripe no longer knows counts as cancelled.
 * @param {object} stripe - Stripe client
 * @param {string | null} stripeSubscriptionId
 * @param {object} logger
 * @returns {Promise<void>} never throws: a failure is logged with the id so the subscription is cancelled by hand
 */
export async function cancelStripeSubscriptionQuietly(stripe, stripeSubscriptionId, logger) {
  if (!stripe || !stripeSubscriptionId) return;
  try {
    await stripe.subscriptions.cancel(stripeSubscriptionId);
  } catch (err) {
    if (isStripeMissing(err)) return;
    logger.error(
      { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.SUBSCRIPTION_NOT_DELETED, stripeSubscriptionId },
      '[platform-billing] could not cancel the Stripe subscription of a revoked plan; cancel it in the Stripe Dashboard by hand',
    );
  }
}

// Whether a payment due on the given day pays the billing period the subscription is in.
function belongsToCurrentPeriod(platformSubscription, dueDate) {
  const periodStart = resolvePeriodStart(platformSubscription);
  if (!periodStart || !dueDate) return true;
  return utcDay(dueDate) >= utcDay(periodStart);
}

/**
 * Moves to FREE the paid plan whose payment of the current period was refunded or disputed (an upgrade charge never ends the plan).
 * @param {object} prisma
 * @param {object} paymentRow - the stored payment
 * @param {object} logger
 * @returns {Promise<{ revoked: boolean, stripeSubscriptionId: string | null }>} the Stripe subscription the caller must cancel when revoked
 */
export async function revokeCurrentPeriod(prisma, paymentRow, logger) {
  const platformSubscription = await prisma.platformSubscription.findUnique({ where: { id: paymentRow.subscriptionId } });
  const notRevoked = { revoked: false, stripeSubscriptionId: null };
  if (!platformSubscription || !isPaidTier(platformSubscription.tier)) return notRevoked;
  if (paymentRow.isUpgrade) {
    logger.info({ paymentId: paymentRow.id, trainerId: platformSubscription.trainerId }, '[platform-billing] upgrade charge the plan no longer remembers revoked — plan kept');
    return notRevoked;
  }
  if (!belongsToCurrentPeriod(platformSubscription, paymentRow.dueDate)) {
    logger.info({ paymentId: paymentRow.id }, '[platform-billing] payment of a previous period revoked — tier kept');
    return notRevoked;
  }
  const revoked = await downgradeSubscriptionToFree(prisma, platformSubscription, {
    releaseBillingLink: true,
    onlyIf: stillOnPaidSubscription(platformSubscription),
  });
  logger.info({ paymentId: paymentRow.id, trainerId: platformSubscription.trainerId, revoked }, '[platform-billing] payment of the current period revoked');
  return revoked ? { revoked, stripeSubscriptionId: platformSubscription.stripeSubscriptionId } : notRevoked;
}

// Puts the row back on the tier and price the period started on, dropping any pending change, only while it still remembers this charge.
async function restoreTierBeforeUpgrade(prisma, platformSubscription, invoiceId) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { ...stillOnPaidSubscription(platformSubscription), upgradedFromTier: { not: null }, upgradePaymentIds: { has: invoiceId } },
    data: {
      tier: platformSubscription.upgradedFromTier,
      priceAmount: platformSubscription.upgradedFromPrice,
      pendingTier: null,
      pendingUpgradePaymentId: null,
      stripePendingInvoiceId: null,
      ...NO_UPGRADE_TO_UNDO,
    },
  });
  return count > 0;
}

/**
 * Undoes the paid upgrades of the period when any of their charges is revoked: back to the starting tier and price, never FREE.
 * @param {object} prisma
 * @param {object} paymentRow - the stored payment of the upgrade invoice
 * @param {object} logger
 * @returns {Promise<{ matched: boolean, undone: object | null }>} `matched` when a plan remembered this charge (nothing else to revoke);
 *   `undone` is the row as it was before the undo, whose Stripe price the caller switches back
 */
export async function undoRefundedUpgrade(prisma, paymentRow, logger) {
  const invoiceId = paymentRow.stripeInvoiceId;
  if (!invoiceId) return { matched: false, undone: null };
  const platformSubscription = await prisma.platformSubscription.findFirst({ where: { upgradePaymentIds: { has: invoiceId } } });
  if (!platformSubscription || !isPaidTier(platformSubscription.upgradedFromTier)) return { matched: false, undone: null };
  const logContext = { paymentId: paymentRow.id, trainerId: platformSubscription.trainerId, tier: platformSubscription.upgradedFromTier };
  if (!(await restoreTierBeforeUpgrade(prisma, platformSubscription, invoiceId))) {
    logger.info(logContext, '[platform-billing] upgrade charge revoked — the plan changed meanwhile, row left as is');
    return { matched: true, undone: null };
  }
  await enforceStudentCapAfterDowngrade(prisma, platformSubscription.trainerId);
  logger.info(logContext, '[platform-billing] upgrade charge revoked — plan back on the tier the period started on');
  return { matched: true, undone: platformSubscription };
}

/**
 * Switches the Stripe subscription of an undone upgrade back to the price the period started on, with no proration.
 * @param {object} stripe - Stripe client
 * @param {object} platformSubscription - the row as it was before the undo
 * @param {object} logger
 * @returns {Promise<void>} never throws: a failure is logged so the price is fixed in the Stripe Dashboard by hand
 */
export async function repriceAfterUpgradeUndone(stripe, platformSubscription, logger) {
  const { stripeSubscriptionId, upgradedFromTier: tier, billingCycle, founderPricing } = platformSubscription;
  try {
    const subscription = await stripe.subscriptions.retrieve(stripeSubscriptionId);
    const price = await resolvePlanPriceId(stripe, tier, billingCycle, founderPricing);
    await stripe.subscriptions.update(stripeSubscriptionId, {
      items: [{ id: subscriptionItemOf(subscription).id, price }],
      proration_behavior: STRIPE_PRORATION.NONE,
    });
  } catch (err) {
    logger.error(
      { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.REPRICE_FAILED, stripeSubscriptionId, trainerId: platformSubscription.trainerId, tier },
      '[platform-billing] upgrade undone but the Stripe subscription kept the upgraded price; switch the price in the Stripe Dashboard by hand',
    );
  }
}

// Marks the payment row REFUNDED only while it is CONFIRMED, so two requests never refund the same payment; the one that loses gets 409.
async function claimRefund(prisma, paymentRow) {
  const { count } = await prisma.platformSubscriptionPayment.updateMany({
    where: { id: paymentRow.id, status: ASAAS_PAYMENT_STATUSES.CONFIRMED },
    data: { status: ASAAS_PAYMENT_STATUSES.REFUNDED },
  });
  if (count === 0) throw planChangedConflict();
}

// Puts a claimed payment row back to CONFIRMED.
async function releaseRefundClaim(prisma, paymentRow) {
  await prisma.platformSubscriptionPayment.updateMany({
    where: { id: paymentRow.id, status: ASAAS_PAYMENT_STATUSES.REFUNDED },
    data: { status: ASAAS_PAYMENT_STATUSES.CONFIRMED },
  });
}

// Payment intent of a payment: the stored one, or read from its invoice (and stored) when the row was saved without it.
async function resolvePaymentIntentId(prisma, stripe, paymentRow) {
  if (paymentRow.stripePaymentIntentId) return paymentRow.stripePaymentIntentId;
  if (!paymentRow.stripeInvoiceId) return null;
  const invoice = await stripe.invoices.retrieve(paymentRow.stripeInvoiceId, WITH_INVOICE_PAYMENTS);
  const paymentIntentId = invoicePaymentIntentId(invoice);
  if (paymentIntentId) {
    await prisma.platformSubscriptionPayment.updateMany({ where: { id: paymentRow.id, stripePaymentIntentId: null }, data: { stripePaymentIntentId: paymentIntentId } });
  }
  return paymentIntentId;
}

// Asks Stripe for the refund of a claimed payment (one idempotency key per payment, so a retry never refunds twice); a failure puts the row back and throws 502 refundFailed.
async function requestClaimedRefund(prisma, stripe, paymentRow, logger) {
  let failure = null;
  try {
    const paymentIntentId = await resolvePaymentIntentId(prisma, stripe, paymentRow);
    if (paymentIntentId) {
      await stripe.refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey: `teufit:refund:${paymentRow.id}` });
      return;
    }
  } catch (err) {
    failure = err;
  }
  await releaseRefundClaim(prisma, paymentRow);
  logger.warn({ errorType: failure?.type ?? null, paymentId: paymentRow.id }, '[platform-billing] guarantee refund not requested (Stripe refused, or no payment intent); payment kept CONFIRMED');
  throw planError(PLATFORM_PLAN_ERRORS.REFUND_FAILED, 'The refund could not be requested right now. Try again shortly.');
}

// Moves the refunded plan to FREE; once the money moved a failure never throws and is logged so the plan is removed by hand.
async function revokeRefundedPlan(prisma, subscription, paymentRow, logger) {
  const logContext = { event: PLATFORM_BILLING_LOG_EVENTS.REFUND_NOT_REVOKED, paymentId: paymentRow.id, trainerId: subscription.trainerId };
  const message = '[platform-billing] guarantee refund accepted by Stripe but the plan was not taken away; remove the plan by hand';
  try {
    const revoked = await downgradeSubscriptionToFree(prisma, subscription, { releaseBillingLink: true, onlyIf: stillOnPaidSubscription(subscription) });
    if (!revoked) logger.error(logContext, message);
  } catch (err) {
    logger.error({ ...logContext, err }, message);
  }
}

/**
 * Refunds the first payment of a plan under the 7-day guarantee, moves the plan to FREE and cancels the Stripe subscription now.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {{ subscription: object, paymentRow: object }} refund - the row of the plan and its CONFIRMED first payment, as they were read
 * @param {object} logger
 * @returns {Promise<void>} throws 409 when another request refunded the payment first and 502 refundFailed when Stripe refuses
 */
export async function refundUnderGuarantee(prisma, stripe, { subscription, paymentRow }, logger) {
  await claimRefund(prisma, paymentRow);
  await requestClaimedRefund(prisma, stripe, paymentRow, logger);
  await revokeRefundedPlan(prisma, subscription, paymentRow, logger);
  await cancelStripeSubscriptionQuietly(stripe, subscription.stripeSubscriptionId, logger);
}
