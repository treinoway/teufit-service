import config from '../../config/index.js';
import {
  ASAAS_CYCLES,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
} from '../constants/platform-plan.js';
import {
  STRIPE_CHECKOUT_MODE,
  STRIPE_PAYMENT_METHOD_TYPES,
  STRIPE_RETURN_PATHS,
  STRIPE_SESSION_STATUSES,
} from '../constants/stripe-billing.js';
import { callStripe, isStripeMissing, stripeFailure } from '../billing/stripe-client.js';
import { callWithCatalogPrices, resolvePlanPriceId } from '../billing/stripe-prices.js';
import { addDays, getBillingSettings, getPlanPrice, resolveFounderState } from '../helpers/platform-billing.js';
import {
  attemptCleanup,
  ensureSubscriptionRow,
  findTrainerWithUser,
  formatBusinessDay,
  hasPaidSubscription,
  planChangedConflict,
  planError,
  validateTierUpgradeable,
} from './platform-plan-shared.js';
import { NO_PENDING_CHANGE } from './platform-tier-change-service.js';

const MS_PER_SECOND = 1000;
const NO_PIX_CODES = Object.freeze({ qrCode: null, pixCopyPaste: null });
const NO_CHECKOUT = Object.freeze({
  stripeCheckoutSessionId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  founderPricing: false,
});

// Whether the first charge waits for the end of the beta: a BETA trainer who checks out before BETA_END_DATE.
function isFirstChargeDeferred(subscription, now, settings) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && settings.betaEndsAt !== null && now.getTime() < settings.betaEndsAt.getTime();
}

/**
 * Works out what a checkout charges and when: founder or list price, today or after the beta grace (a trial until then).
 * @param {object} subscription - the row of the trainer
 * @param {{ tier: string, billingCycle: string, now: Date, settings: object }} checkout
 * @returns {{ amount: number, founderApplied: boolean, firstChargeAt: Date | null, firstChargeDate: string, founderEligibleUntil: Date | null }}
 *   `firstChargeAt` is set only when the first charge is deferred
 */
export function buildCheckoutTerms(subscription, { tier, billingCycle, now, settings }) {
  const founder = resolveFounderState(subscription, now, settings);
  const price = getPlanPrice(tier, billingCycle, founder.eligible, settings);
  const firstChargeAt = isFirstChargeDeferred(subscription, now, settings) ? addDays(settings.betaEndsAt, settings.founderGraceDays) : null;
  return {
    amount: price.amount,
    founderApplied: price.founderApplied,
    firstChargeAt,
    firstChargeDate: formatBusinessDay(firstChargeAt ?? now),
    founderEligibleUntil: founder.active ? subscription.founderEligibleUntil : founder.expiresAt,
  };
}

/**
 * Expires a Checkout Session that is still open, so its link can no longer be paid.
 * @param {object} stripe - Stripe client
 * @param {string} sessionId
 * @returns {Promise<boolean>} false when the session was already paid (complete); true when it is gone, expired now or there was none
 */
export async function expireOpenSession(stripe, sessionId) {
  if (!sessionId) return true;
  try {
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (session.status === STRIPE_SESSION_STATUSES.COMPLETE) return false;
    if (session.status === STRIPE_SESSION_STATUSES.OPEN) await stripe.checkout.sessions.expire(sessionId);
    return true;
  } catch (error) {
    if (isStripeMissing(error)) return true;
    throw stripeFailure(error);
  }
}

// Where clause of the row while it carries the claim this request took at `claimedAt` and no session yet.
function ownClaim(subscription, claimedAt) {
  return { id: subscription.id, stripeCheckoutSessionId: null, checkoutPendingSince: claimedAt };
}

// Claims the row for this checkout: one atomic write that only matches the state that was read and takes the old session off.
async function claimCheckout(prisma, subscription, claimedAt) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      id: subscription.id,
      stripeSubscriptionId: subscription.stripeSubscriptionId ?? null,
      stripeCheckoutSessionId: subscription.stripeCheckoutSessionId ?? null,
      checkoutPendingSince: subscription.checkoutPendingSince ?? null,
    },
    data: { stripeCheckoutSessionId: null, checkoutPendingSince: claimedAt },
  });
  if (count === 0) throw planChangedConflict();
}

// Expires the open session this checkout replaces; a session already paid gives the row back and answers 409.
async function expireReplacedSession(prisma, stripe, subscription, claimedAt) {
  const sessionId = subscription.stripeCheckoutSessionId;
  if (!sessionId) return;
  const restore = () =>
    prisma.platformSubscription.updateMany({
      where: ownClaim(subscription, claimedAt),
      data: { stripeCheckoutSessionId: sessionId, checkoutPendingSince: subscription.checkoutPendingSince },
    });
  let expired;
  try {
    expired = await expireOpenSession(stripe, sessionId);
  } catch (error) {
    await attemptCleanup(restore);
    throw error;
  }
  if (expired) return;
  await restore();
  throw planChangedConflict();
}

// Display name of the trainer for the Stripe customer: first and last name, or the email when both are empty.
function customerDisplayName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
}

// Returns the Stripe customer of the trainer, creating it (and storing it at once, so it is reused) when the row has none.
async function ensureStripeCustomer(prisma, stripe, { trainer, subscription, claimedAt }) {
  if (subscription.stripeCustomerId) return subscription.stripeCustomerId;
  const customer = await callStripe(() =>
    stripe.customers.create(
      { email: trainer.user.email, name: customerDisplayName(trainer.user), metadata: { trainerId: trainer.id } },
      { idempotencyKey: `teufit:customer:${subscription.id}:${claimedAt.getTime()}` },
    ),
  );
  await prisma.platformSubscription.updateMany({ where: ownClaim(subscription, claimedAt), data: { stripeCustomerId: customer.id } });
  return customer.id;
}

// Subscription data of the session: the trainer and tier as metadata, and the trial until the first charge of a BETA trainer.
function subscriptionData(checkout, terms) {
  const data = { metadata: { trainerId: checkout.trainerId, tier: checkout.tier } };
  if (terms.firstChargeAt) data.trial_end = Math.floor(terms.firstChargeAt.getTime() / MS_PER_SECOND);
  return data;
}

// Creates the Checkout Session in subscription mode (card only) for the price of the terms; a session without a URL is a failure.
async function createCheckoutSession(stripe, { customerId, checkout, terms, subscription, claimedAt }) {
  const price = await resolvePlanPriceId(stripe, checkout.tier, checkout.billingCycle, terms.founderApplied);
  const session = await callWithCatalogPrices(stripe, () =>
    stripe.checkout.sessions.create(
      {
        mode: STRIPE_CHECKOUT_MODE,
        customer: customerId,
        client_reference_id: checkout.trainerId,
        line_items: [{ price, quantity: 1 }],
        allowed_payment_method_types: [...STRIPE_PAYMENT_METHOD_TYPES],
        success_url: `${config.web.baseUrl}${STRIPE_RETURN_PATHS.CHECKOUT_SUCCESS}`,
        cancel_url: `${config.web.baseUrl}${STRIPE_RETURN_PATHS.CHECKOUT_CANCEL}`,
        metadata: { trainerId: checkout.trainerId },
        subscription_data: subscriptionData(checkout, terms),
      },
      { idempotencyKey: `teufit:checkout:${subscription.id}:${claimedAt.getTime()}` },
    ),
  );
  if (!session?.url) throw stripeFailure(null);
  return session;
}

// Records the session on the row as its open checkout, only while this request still holds the claim.
async function linkClaimedSession(prisma, { subscription, checkout, terms, claimedAt }, sessionId) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownClaim(subscription, claimedAt),
    data: {
      stripeCheckoutSessionId: sessionId,
      billingCycle: checkout.billingCycle,
      priceAmount: terms.amount,
      founderPricing: terms.founderApplied,
      founderEligibleUntil: terms.founderEligibleUntil,
      ...NO_PENDING_CHANGE,
      ...NO_UPGRADE_TO_UNDO,
    },
  });
  return count > 0;
}

// Opens the session of a claimed checkout and links it to the row; when anything fails the claim is released and the error goes on.
async function openClaimedCheckout(prisma, stripe, opening) {
  try {
    const customerId = await ensureStripeCustomer(prisma, stripe, opening);
    const session = await createCheckoutSession(stripe, { ...opening, customerId });
    if (await linkClaimedSession(prisma, opening, session.id)) return session;
    await attemptCleanup(() => expireOpenSession(stripe, session.id));
    throw planChangedConflict();
  } catch (error) {
    await attemptCleanup(() => prisma.platformSubscription.updateMany({ where: ownClaim(opening.subscription, opening.claimedAt), data: NO_CHECKOUT }));
    throw error;
  }
}

/**
 * Starts the Stripe Checkout of a paid tier; the tier only changes when Stripe confirms the payment (webhook).
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {{ trainerId: string, tier: string, billingCycle?: string }} checkoutInput
 * @returns {Promise<object>} checkoutUrl of the hosted page, the amount and the first charge day as dueDate and firstChargeDate (Pix fields always null)
 */
export async function createBillingCheckout(prisma, stripe, checkoutInput) {
  const checkout = { ...checkoutInput, billingCycle: checkoutInput.billingCycle ?? ASAAS_CYCLES.MONTHLY };
  validateTierUpgradeable(checkout.tier);
  const trainer = await findTrainerWithUser(prisma, checkout.trainerId);
  const subscription = await ensureSubscriptionRow(prisma, checkout.trainerId);
  if (hasPaidSubscription(subscription)) {
    throw planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE, 'You already have a paid subscription. Change or cancel it instead.');
  }
  const claimedAt = new Date();
  const terms = buildCheckoutTerms(subscription, { tier: checkout.tier, billingCycle: checkout.billingCycle, now: claimedAt, settings: getBillingSettings() });

  await claimCheckout(prisma, subscription, claimedAt);
  await expireReplacedSession(prisma, stripe, subscription, claimedAt);
  const session = await openClaimedCheckout(prisma, stripe, { trainer, subscription, terms, checkout, claimedAt });

  return {
    checkoutUrl: session.url,
    ...NO_PIX_CODES,
    dueDate: terms.firstChargeDate,
    firstChargeDate: terms.firstChargeDate,
    amount: terms.amount,
    billingCycle: checkout.billingCycle,
    subscriptionId: session.id,
  };
}

/**
 * Drops a checkout that was never paid: the row forgets it first, then its session is expired; a session already paid gives it back (409).
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {object} subscription - the row as it was read, still holding the checkout
 * @returns {Promise<{ cancelAtPeriodEnd: false, refunded: false }>}
 */
export async function cancelPendingCheckout(prisma, stripe, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, stripeCheckoutSessionId: subscription.stripeCheckoutSessionId, checkoutPendingSince: subscription.checkoutPendingSince },
    data: NO_CHECKOUT,
  });
  if (count === 0) throw planChangedConflict();
  const reattach = () =>
    prisma.platformSubscription.updateMany({
      where: { id: subscription.id, stripeCheckoutSessionId: null, checkoutPendingSince: null },
      data: {
        stripeCheckoutSessionId: subscription.stripeCheckoutSessionId,
        checkoutPendingSince: subscription.checkoutPendingSince,
        billingCycle: subscription.billingCycle,
        priceAmount: subscription.priceAmount,
        founderPricing: subscription.founderPricing,
      },
    });
  let expired;
  try {
    expired = await expireOpenSession(stripe, subscription.stripeCheckoutSessionId);
  } catch (error) {
    await attemptCleanup(reattach);
    throw error;
  }
  if (expired) return { cancelAtPeriodEnd: false, refunded: false };
  await reattach();
  throw planChangedConflict();
}
