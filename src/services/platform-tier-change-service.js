import {
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TIER_CHANGE_KINDS,
  UPGRADE_CLAIM_ABANDONED_AFTER_MS,
  isPaidTier,
  isSameTier,
  isTierUpgrade,
} from '../constants/platform-plan.js';
import { STRIPE_BILLING_REASONS, STRIPE_INVOICE_STATUSES, STRIPE_PENDING_IF_INCOMPLETE, STRIPE_PRORATION } from '../constants/stripe-billing.js';
import { callStripe, stripeFailure } from '../billing/stripe-client.js';
import { callWithCatalogPrices, resolvePlanPriceId } from '../billing/stripe-prices.js';
import { WITH_INVOICE_PAYMENTS, WITH_LATEST_INVOICE_PAYMENTS, fromCents, idOf, readSubscriptionTerms, subscriptionItemOf } from '../billing/stripe-objects.js';
import { getPlanPrice, resolveFounderState } from '../helpers/platform-billing.js';
import { formatDateOnly } from '../helpers/date-helpers.js';
import { reactivateStudentsUpToCap } from './platform-plan-service.js';
import { recordPaidInvoice } from './platform-payment-records.js';
import {
  assertHasPaidSubscription,
  assertStripeSubscription,
  attemptCleanup,
  formatBusinessDay,
  planChangedConflict,
  planError,
  requireActiveSubscription,
  throwAlreadyOnTier,
  validateTierUpgradeable,
} from './platform-plan-shared.js';

const NO_PAYMENT_LINKS = Object.freeze({ checkoutUrl: null, qrCode: null, pixCopyPaste: null });
// Row data of a plan with no pending tier change and no upgrade invoice to wait for.
export const NO_PENDING_CHANGE = Object.freeze({ pendingTier: null, pendingUpgradePaymentId: null, stripePendingInvoiceId: null });

// Throws 409 while the plan cannot be changed: a renewal is unpaid, it ends with the period, or another tier change is still pending.
function assertChangeAllowed(subscription, newTier) {
  if (subscription.status === PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE) {
    throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'This plan has an overdue payment. Pay it before changing the plan.');
  }
  if (subscription.cancelAtPeriodEnd) {
    throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'This plan is cancelled at the end of the period and cannot be changed.');
  }
  if (subscription.pendingTier && !isSameTier(newTier, subscription.tier)) {
    throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'Another plan change is pending. Cancel it before asking for a new one.');
  }
}

// Throws 409 unless the current tier is a paid one (a FREE or BETA row has no price to change from).
function assertBilledTier(subscription) {
  if (isPaidTier(subscription.tier)) return;
  throw planError(PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION, 'This plan is not billed through a paid subscription.');
}

// Reads the plan and runs every guard of a tier change; the same tier is only accepted while a change is pending (asking for it undoes that change).
async function readChangeablePlan(prisma, trainerId, newTier) {
  validateTierUpgradeable(newTier);
  const subscription = await requireActiveSubscription(prisma, trainerId);
  assertHasPaidSubscription(subscription);
  assertStripeSubscription(subscription);
  assertBilledTier(subscription);
  assertChangeAllowed(subscription, newTier);
  if (isSameTier(subscription.tier, newTier) && !subscription.pendingTier) throwAlreadyOnTier();
  return subscription;
}

// Terms of a change to another tier: the new tier's price for the cycle of the plan, founder price included when it applies.
function buildTierChange(subscription, newTier, now) {
  const founderEligible = subscription.founderPricing || resolveFounderState(subscription, now).eligible;
  const price = getPlanPrice(newTier, subscription.billingCycle, founderEligible);
  return { subscription, newTier, price, founderEligible, now };
}

// Throws 409 when the paid period is already over: there is no remaining share to prorate until the renewal is paid.
function assertPeriodStillRunning(subscription, now) {
  const { currentPeriodEnd } = subscription;
  if (!currentPeriodEnd || currentPeriodEnd.getTime() > now.getTime()) return;
  throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'The paid period is over. Wait for the renewal to be confirmed before upgrading.');
}

// Item and price of a switch of the Stripe subscription to a tier: its single item, the catalog price of the tier.
async function priceSwitchItems(stripe, subscription, tier, founderEligible) {
  const stripeSubscription = await callStripe(() => stripe.subscriptions.retrieve(subscription.stripeSubscriptionId));
  const price = await resolvePlanPriceId(stripe, tier, subscription.billingCycle, founderEligible);
  return [{ id: subscriptionItemOf(stripeSubscription).id, price }];
}

// Switches the Stripe subscription to the price of a tier from the next invoice on, with no proration (downgrades and undos).
async function switchPriceWithoutProration(stripe, subscription, tier, founderEligible) {
  const items = await priceSwitchItems(stripe, subscription, tier, founderEligible);
  await callWithCatalogPrices(stripe, () => stripe.subscriptions.update(subscription.stripeSubscriptionId, { items, proration_behavior: STRIPE_PRORATION.NONE }));
}

// Marks the tier change as pending only while no other change is; the request that loses the race gets 409.
async function claimTierChange(prisma, subscription, newTier) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, tier: subscription.tier, stripeSubscriptionId: subscription.stripeSubscriptionId, pendingTier: null },
    data: { pendingTier: newTier },
  });
  if (count === 0) {
    throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'Another plan change is pending. Cancel it before asking for a new one.');
  }
}

// Where clause of the row while it carries the claim of this tier change and no pending invoice yet.
function ownChangeClaim(subscription, newTier) {
  return { id: subscription.id, tier: subscription.tier, stripeSubscriptionId: subscription.stripeSubscriptionId, pendingTier: newTier, stripePendingInvoiceId: null };
}

// Releases the claim of a tier change while the row still carries it.
function releaseChangeClaim(prisma, subscription, newTier) {
  return prisma.platformSubscription.updateMany({ where: ownChangeClaim(subscription, newTier), data: NO_PENDING_CHANGE });
}

// Schedules a downgrade: the lower tier is claimed as pending, then Stripe bills its price from the next invoice; the tier flips when that renewal is paid.
async function scheduleDowngrade(prisma, stripe, { subscription, newTier, founderEligible }) {
  await claimTierChange(prisma, subscription, newTier);
  try {
    await switchPriceWithoutProration(stripe, subscription, newTier, founderEligible);
  } catch (error) {
    await attemptCleanup(() => releaseChangeClaim(prisma, subscription, newTier));
    throw error;
  }
  return {
    tier: subscription.tier,
    pendingTier: newTier,
    effectiveAt: subscription.currentPeriodEnd ? subscription.currentPeriodEnd.toISOString() : null,
  };
}

// Row data that remembers a paid upgrade (the first of the period stores the starting tier and price, later ones add their invoice).
export function upgradeToUndo(subscription, invoiceId) {
  if (subscription.upgradedFromTier) return { upgradePaymentIds: { push: invoiceId } };
  const startingPrice = subscription.priceAmount ?? getPlanPrice(subscription.tier, subscription.billingCycle, subscription.founderPricing).amount;
  return { upgradedFromTier: subscription.tier, upgradedFromPrice: startingPrice, upgradePaymentIds: [invoiceId] };
}

// Whether the invoice is the paid proration charge of an upgrade (a zero or missing invoice charges nothing to undo).
function isPaidUpgradeInvoice(invoice) {
  return Boolean(invoice) && invoice.billing_reason === STRIPE_BILLING_REASONS.UPDATE && Number(invoice.amount_paid) > 0;
}

// Applies an upgrade whose proration was paid in the same call, records its payment and unblocks students, all in one transaction.
function applyPaidUpgrade(prisma, change, invoice) {
  return prisma.$transaction((tx) => applyPaidUpgradeWrites(tx, change, invoice));
}

// Writes of a paid upgrade: the tier while the row still carries the claim, its payment and the students back up to the cap.
async function applyPaidUpgradeWrites(prisma, change, invoice) {
  const { subscription, newTier, price, now } = change;
  const paidUpgrade = isPaidUpgradeInvoice(invoice);
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownChangeClaim(subscription, newTier),
    data: {
      tier: newTier,
      ...NO_PENDING_CHANGE,
      priceAmount: price.amount,
      founderPricing: subscription.founderPricing || price.founderApplied,
      ...(paidUpgrade ? upgradeToUndo(subscription, invoice.id) : {}),
    },
  });
  if (count === 0) return false;
  if (paidUpgrade) await recordPaidInvoice(prisma, subscription, invoice, { tier: newTier, billingCycle: null, isUpgrade: true, now });
  await reactivateStudentsUpToCap(prisma, subscription.trainerId);
  return true;
}

// Keeps the upgrade pending on the row with the invoice the trainer has to pay (card authentication).
async function storePendingUpgrade(prisma, { subscription, newTier }, invoice) {
  const { count } = await prisma.platformSubscription.updateMany({ where: ownChangeClaim(subscription, newTier), data: { stripePendingInvoiceId: invoice.id } });
  return count > 0;
}

/**
 * Reads the latest invoice of a Stripe subscription with its payments, expanded or not.
 * @param {object} stripe - Stripe client
 * @param {object} stripeSubscription
 * @returns {Promise<object> | object | null} null when the subscription has no invoice; throws 502 when Stripe fails
 */
export function loadLatestInvoice(stripe, stripeSubscription) {
  const latest = stripeSubscription.latest_invoice;
  if (latest && typeof latest === 'object') return latest;
  const invoiceId = idOf(latest);
  return invoiceId ? callStripe(() => stripe.invoices.retrieve(invoiceId, WITH_INVOICE_PAYMENTS)) : null;
}

// Whether the invoice.paid webhook already applied this upgrade: the row holds the new tier and remembers the invoice among its upgrades.
async function webhookAppliedUpgrade(prisma, { subscription, newTier }, invoice) {
  if (!invoice) return false;
  const row = await prisma.platformSubscription.findUnique({ where: { id: subscription.id } });
  return row?.tier === newTier && Boolean(row.upgradePaymentIds?.includes(invoice.id));
}

// Settles an upgrade paid in the request: applied now, or already applied by the webhook that committed first; null when the row moved elsewhere.
async function settlePaidUpgrade(prisma, change, invoice) {
  const applied = (await applyPaidUpgrade(prisma, change, invoice)) || (await webhookAppliedUpgrade(prisma, change, invoice));
  return applied ? { tier: change.newTier, pendingTier: null, ...NO_PAYMENT_LINKS, amount: fromCents(invoice?.amount_paid) } : null;
}

// Answer of an upgrade kept pending: the tier in force, the pending tier and the invoice page the trainer has to pay.
function pendingUpgradeAnswer({ subscription, newTier }, invoice) {
  return { tier: subscription.tier, pendingTier: newTier, ...NO_PAYMENT_LINKS, checkoutUrl: invoice.hosted_invoice_url ?? null, amount: fromCents(invoice.amount_due) };
}

// Settles an upgrade Stripe accepted: applied now when paid, kept pending with the invoice page otherwise; null (its open invoice voided) when the row moved.
async function settleUpgrade(prisma, stripe, change, stripeSubscription, logger) {
  const invoice = await loadLatestInvoice(stripe, stripeSubscription);
  if (!stripeSubscription.pending_update) return settlePaidUpgrade(prisma, change, invoice);
  if (invoice && (await storePendingUpgrade(prisma, change, invoice))) return pendingUpgradeAnswer(change, invoice);
  await voidPendingInvoiceQuietly(stripe, { stripePendingInvoiceId: idOf(invoice), trainerId: change.subscription.trainerId }, logger);
  return null;
}

// Reports an upgrade Stripe charged while the row changed meanwhile, so the charge is checked by hand.
function reportUnsettledUpgrade(logger, { subscription, newTier }) {
  logger.error(
    { event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT, trainerId: subscription.trainerId, stripeSubscriptionId: subscription.stripeSubscriptionId, tier: newTier },
    '[platform-billing] upgrade accepted by Stripe but the plan changed meanwhile; check the subscription in the Stripe Dashboard',
  );
}

// Starts an upgrade: Stripe switches the price and invoices the proration now, applying it only once that invoice is paid.
async function scheduleUpgrade(prisma, stripe, change, logger) {
  const { subscription, newTier, founderEligible } = change;
  assertPeriodStillRunning(subscription, change.now);
  await claimTierChange(prisma, subscription, newTier);
  let stripeSubscription;
  try {
    const items = await priceSwitchItems(stripe, subscription, newTier, founderEligible);
    stripeSubscription = await callWithCatalogPrices(stripe, () =>
      stripe.subscriptions.update(
        subscription.stripeSubscriptionId,
        { items, proration_behavior: STRIPE_PRORATION.ALWAYS_INVOICE, payment_behavior: STRIPE_PENDING_IF_INCOMPLETE, ...WITH_LATEST_INVOICE_PAYMENTS },
        { idempotencyKey: `teufit:upgrade:${subscription.id}:${newTier}:${change.now.getTime()}` },
      ),
    );
  } catch (error) {
    await attemptCleanup(() => releaseChangeClaim(prisma, subscription, newTier));
    throw error;
  }
  const settled = await settleUpgrade(prisma, stripe, change, stripeSubscription, logger);
  if (settled) return settled;
  reportUnsettledUpgrade(logger, change);
  throw planChangedConflict();
}

/**
 * Voids the unpaid proration invoice of an upgrade that will not happen, so it can no longer be paid.
 * @param {object} stripe - Stripe client
 * @param {{ stripePendingInvoiceId: string | null, trainerId: string }} subscription - the row as it was read
 * @param {object} logger
 * @returns {Promise<void>} never throws: an invoice already void, paid or gone is left as is (logged)
 */
export async function voidPendingInvoiceQuietly(stripe, { stripePendingInvoiceId, trainerId }, logger) {
  if (!stripePendingInvoiceId) return;
  try {
    await stripe.invoices.voidInvoice(stripePendingInvoiceId);
  } catch (err) {
    logger.info({ errorType: err?.type ?? null, trainerId, invoiceId: stripePendingInvoiceId }, '[platform-billing] pending upgrade invoice not voided (no longer open)');
  }
}

// Settles a void Stripe refused by the status of the invoice: already void is done, paid is a 409 (the webhook applies it), anything else a 502.
async function settleRefusedVoid(stripe, invoiceId, voidError) {
  const invoice = await callStripe(() => stripe.invoices.retrieve(invoiceId));
  if (invoice.status === STRIPE_INVOICE_STATUSES.VOID) return;
  if (invoice.status === STRIPE_INVOICE_STATUSES.PAID) throw planChangedConflict();
  throw stripeFailure(voidError);
}

/**
 * Voids the unpaid proration invoice of a pending upgrade, which also discards the pending update of the Stripe subscription.
 * @param {object} stripe - Stripe client
 * @param {string} invoiceId - the stripePendingInvoiceId of the row
 * @returns {Promise<void>} resolves when the invoice is void (now or already); throws 409 when it was paid meanwhile and 502 when Stripe fails
 */
export async function voidPendingUpgradeInvoice(stripe, invoiceId) {
  try {
    await stripe.invoices.voidInvoice(invoiceId);
  } catch (voidError) {
    await settleRefusedVoid(stripe, invoiceId, voidError);
  }
}

/**
 * Whether the row carries the claim of an upgrade whose request is still settling at Stripe (a higher pending tier, no invoice id yet).
 * @param {{ tier: string, pendingTier: string | null, stripePendingInvoiceId: string | null }} subscription - the row as it was read
 * @returns {boolean}
 */
export function isUpgradeStillSettling(subscription) {
  return Boolean(subscription.pendingTier) && !subscription.stripePendingInvoiceId && isTierUpgrade(subscription.tier, subscription.pendingTier);
}

// Drops the pending change from the row while it still carries it as read, its invoice id included; whether the row was written.
async function releasePendingChange(prisma, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      id: subscription.id,
      tier: subscription.tier,
      stripeSubscriptionId: subscription.stripeSubscriptionId,
      pendingTier: subscription.pendingTier,
      stripePendingInvoiceId: subscription.stripePendingInvoiceId,
    },
    data: NO_PENDING_CHANGE,
  });
  return count > 0;
}

// Drops the pending change from the row while it still carries it; 409 when the row moved.
async function dropPendingChange(prisma, subscription) {
  if (!(await releasePendingChange(prisma, subscription))) throw planChangedConflict();
}

// Whether the row is still on the tier and Stripe subscription read, with nothing pending (a webhook already dropped the change).
async function pendingChangeAlreadyDropped(prisma, subscription) {
  const row = await prisma.platformSubscription.findUnique({ where: { id: subscription.id } });
  return (
    row?.tier === subscription.tier && row.stripeSubscriptionId === subscription.stripeSubscriptionId && row.pendingTier === null && row.stripePendingInvoiceId === null
  );
}

// Whether the claim of an upgrade still settling was last written long enough ago to belong to a request that died.
function isAbandonedClaim(subscription, now) {
  return Boolean(subscription.updatedAt) && now.getTime() - subscription.updatedAt.getTime() > UPGRADE_CLAIM_ABANDONED_AFTER_MS;
}

// Discards at Stripe what an abandoned upgrade claim left: voids the invoice of a pending update; 409 when Stripe already bills a higher tier.
async function discardAbandonedUpgradeAtStripe(stripe, subscription) {
  const stripeSubscription = await callStripe(() => stripe.subscriptions.retrieve(subscription.stripeSubscriptionId));
  const billedTier = readSubscriptionTerms(stripeSubscription)?.tier;
  if (billedTier && isTierUpgrade(subscription.tier, billedTier)) throw planChangedConflict();
  const pendingInvoiceId = stripeSubscription.pending_update ? idOf(stripeSubscription.latest_invoice) : null;
  if (pendingInvoiceId) await voidPendingUpgradeInvoice(stripe, pendingInvoiceId);
}

/**
 * Clears the claim of an upgrade still settling once it is abandoned (older than UPGRADE_CLAIM_ABANDONED_AFTER_MS), after discarding its pending update at Stripe.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {object} subscription - the row as it was read
 * @param {Date} [now]
 * @returns {Promise<object>} the row to go on with: as read when it carries no settling claim, without the pending change once released;
 *   throws 409 while the claim is recent, when Stripe already bills the upgrade or the row moved, and 502 when Stripe fails
 */
export async function releaseSettlingUpgradeClaim(prisma, stripe, subscription, now = new Date()) {
  if (!isUpgradeStillSettling(subscription)) return subscription;
  if (!isAbandonedClaim(subscription, now)) throw planChangedConflict();
  await discardAbandonedUpgradeAtStripe(stripe, subscription);
  const released = (await releasePendingChange(prisma, subscription)) || (await pendingChangeAlreadyDropped(prisma, subscription));
  if (!released) throw planChangedConflict();
  return { ...subscription, ...NO_PENDING_CHANGE };
}

// Undoes a pending upgrade: its invoice is voided first (nothing changes when that fails), then the row drops the upgrade unless a webhook already did.
async function cancelPendingUpgrade(prisma, stripe, subscription) {
  await voidPendingUpgradeInvoice(stripe, subscription.stripePendingInvoiceId);
  const dropped = (await releasePendingChange(prisma, subscription)) || (await pendingChangeAlreadyDropped(prisma, subscription));
  if (!dropped) throw planChangedConflict();
  return { tier: subscription.tier, pendingTier: null };
}

// Undoes a pending change: an upgrade by voiding its invoice (a settling claim only once abandoned); a downgrade drops from the row and Stripe goes back to the current price.
async function cancelPendingChange(prisma, stripe, subscription) {
  if (subscription.stripePendingInvoiceId) return cancelPendingUpgrade(prisma, stripe, subscription);
  if (isUpgradeStillSettling(subscription)) {
    await releaseSettlingUpgradeClaim(prisma, stripe, subscription);
    return { tier: subscription.tier, pendingTier: null };
  }
  await dropPendingChange(prisma, subscription);
  try {
    await switchPriceWithoutProration(stripe, subscription, subscription.tier, subscription.founderPricing);
  } catch (error) {
    await attemptCleanup(() =>
      prisma.platformSubscription.updateMany({
        where: { id: subscription.id, tier: subscription.tier, stripeSubscriptionId: subscription.stripeSubscriptionId, pendingTier: null },
        data: { pendingTier: subscription.pendingTier },
      }),
    );
    throw error;
  }
  return { tier: subscription.tier, pendingTier: null };
}

/**
 * Upgrades or downgrades the paid tier on Stripe: an upgrade is paid pro rata first, a downgrade waits for the next renewal.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} trainerId
 * @param {string} newTier
 * @param {object} [logger]
 * @returns {Promise<object>} tier in force, pendingTier, checkoutUrl (hosted invoice when the card needs authentication) and amount
 */
export async function changeBillingTier(prisma, stripe, trainerId, newTier, logger = console) {
  const subscription = await readChangeablePlan(prisma, trainerId, newTier);
  if (isSameTier(subscription.tier, newTier)) return cancelPendingChange(prisma, stripe, subscription);
  const change = buildTierChange(subscription, newTier, new Date());
  if (isTierUpgrade(subscription.tier, newTier)) return scheduleUpgrade(prisma, stripe, change, logger);
  return scheduleDowngrade(prisma, stripe, change);
}

// Asks Stripe what the proration of switching the subscription to the new tier would invoice now, without changing anything.
async function previewUpgradeAmount(stripe, change) {
  const { subscription, newTier, founderEligible } = change;
  const items = await priceSwitchItems(stripe, subscription, newTier, founderEligible);
  const preview = await callStripe(() =>
    stripe.invoices.createPreview({
      customer: subscription.stripeCustomerId ?? undefined,
      subscription: subscription.stripeSubscriptionId,
      subscription_details: { items, proration_behavior: STRIPE_PRORATION.ALWAYS_INVOICE },
    }),
  );
  return fromCents(preview.amount_due);
}

/**
 * Previews what POST /trainer/platform-plan/change would do, with its guards and the proration Stripe would invoice, without changing anything.
 * @param {object} prisma
 * @param {object} stripe - Stripe client
 * @param {string} trainerId
 * @param {string} newTier
 * @param {Date} [now]
 * @returns {Promise<{ tier: string, kind: string, amount: number | null, effectiveAt: string | null }>} `amount` is the proration of an
 *   upgrade, null for a downgrade; `effectiveAt` is the São Paulo day the change is paid or takes effect
 */
export async function previewBillingTierChange(prisma, stripe, trainerId, newTier, now = new Date()) {
  const subscription = await readChangeablePlan(prisma, trainerId, newTier);
  // why: asking for the current tier undoes the pending change; there is no upgrade or downgrade to preview, so it answers as POST /change does without one.
  if (isSameTier(subscription.tier, newTier)) throwAlreadyOnTier();
  const change = buildTierChange(subscription, newTier, now);
  if (!isTierUpgrade(subscription.tier, newTier)) {
    return { tier: newTier, kind: TIER_CHANGE_KINDS.DOWNGRADE, amount: null, effectiveAt: formatDateOnly(subscription.currentPeriodEnd) };
  }
  assertPeriodStillRunning(subscription, now);
  return { tier: newTier, kind: TIER_CHANGE_KINDS.UPGRADE, amount: await previewUpgradeAmount(stripe, change), effectiveAt: formatBusinessDay(now) };
}
