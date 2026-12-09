import { AppError } from '../errors/app-error.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_MINIMUM_CHARGE,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TIER_CHANGE_KINDS,
  isPaidTier,
  isSameTier,
  isTierUpgrade,
  normalizeTier,
} from '../constants/platform-plan.js';
import * as asaasClient from '../billing/asaas-client.js';
import {
  addDays,
  getBillingSettings,
  getPlanPrice,
  normalizeTaxId,
  resolveFounderState,
  resolvePeriodStart,
  roundMoney,
} from '../helpers/platform-billing.js';
import { reactivateStudentsUpToCap } from './platform-plan-service.js';
import { formatDateOnly } from '../helpers/date-helpers.js';
import {
  assertHasPaidSubscription,
  buildExternalReference,
  findTrainerWithUser,
  formatDateForAsaas,
  requireActiveSubscription,
  throwAlreadyOnTier,
  validateTierUpgradeable,
} from './asaas-subscription-shared.js';

const ASAAS_NOT_FOUND_STATUS = 404;
const UPGRADE_REFERENCE_PATTERN = /^upgrade:([A-Z]+):trainer:(.+)$/;
const CYCLE_LABELS = Object.freeze({ [ASAAS_CYCLES.MONTHLY]: 'Mensal', [ASAAS_CYCLES.YEARLY]: 'Anual' });
const NO_PAYMENT_LINKS = Object.freeze({ checkoutUrl: null, qrCode: null, pixCopyPaste: null });
const NO_CHECKOUT = Object.freeze({
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  founderPricing: false,
});
const NO_PENDING_CHANGE = Object.freeze({ pendingTier: null, pendingUpgradePaymentId: null });

// Builds the AppError of a PLATFORM_PLAN_ERRORS definition.
function planError(definition, message) {
  return new AppError({ httpStatus: definition.status, error: definition.code, messageCode: definition.messageCode, message });
}

// Reference of the one-off charge that pays the prorated difference of an upgrade.
function buildUpgradeReference(tier, trainerId) {
  return `upgrade:${tier}:trainer:${trainerId}`;
}

// Reads the target tier (a retired PLATINUM reads as PRO) and the trainer out of an upgrade charge reference, or null for any other reference.
export function parseUpgradeReference(externalReference) {
  const match = UPGRADE_REFERENCE_PATTERN.exec(externalReference ?? '');
  return match ? { tier: normalizeTier(match[1]), trainerId: match[2] } : null;
}

// Whether the row is a BETA plan that keeps a bought tier waiting for the paid period to start.
function isBetaWithBoughtTier(subscription) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && Boolean(subscription.pendingTier);
}

// Whether the row holds an Asaas subscription that was already paid: for a paid tier, or by a BETA trainer ahead of the paid period.
function hasPaidSubscription(subscription) {
  if (!subscription.asaasSubscriptionId || subscription.checkoutPendingSince) return false;
  return isPaidTier(subscription.tier) || isBetaWithBoughtTier(subscription);
}

// Returns the subscription row of the trainer, creating the FREE one a trainer without a row starts from.
function ensureSubscriptionRow(prisma, trainerId) {
  return prisma.platformSubscription.upsert({
    where: { trainerId },
    create: { trainerId, tier: PLATFORM_PLAN_TIERS.FREE, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE },
    update: {},
  });
}

// Builds the 409 of a checkout that another request (or a payment) changed while this one was working on it.
function checkoutConflict() {
  return planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT, 'Your checkout changed in the meantime. Reload and try again.');
}

// Runs a cleanup step whose own failure must not replace the error the caller is about to rethrow.
async function attemptCleanup(cleanup) {
  try {
    await cleanup();
  } catch {
    // why: the caller rethrows the error that started the cleanup; a second failure here would hide it.
  }
}

// Picks the CPF/CNPJ of the checkout: the one sent (validated) or the stored one; throws 400 invalidTaxId otherwise.
function resolveTaxId(sentTaxId, subscription) {
  const candidate = sentTaxId ?? subscription.cpfCnpj;
  const taxId = normalizeTaxId(candidate);
  if (taxId) return taxId;
  throw planError(PLATFORM_PLAN_ERRORS.INVALID_TAX_ID, 'A valid CPF or CNPJ is required.');
}

// Deletes a subscription at Asaas; one that Asaas no longer knows counts as deleted.
export async function deleteAsaasSubscription(asaasConfig, httpClient, asaasSubscriptionId) {
  try {
    await asaasClient.deleteSubscription(httpClient, asaasConfig, asaasSubscriptionId);
  } catch (error) {
    if (error?.details?.asaasStatus !== ASAAS_NOT_FOUND_STATUS) throw error;
  }
}

// Where clause of the row while it carries the claim this request took at `claimedAt` and no checkout yet.
function ownClaim(subscription, claimedAt) {
  return { id: subscription.id, asaasSubscriptionId: null, checkoutPendingSince: claimedAt };
}

// Claims the row for this checkout: one atomic write that only matches the state that was read and takes the old Asaas link off.
async function claimCheckout(prisma, subscription, claimedAt) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      id: subscription.id,
      asaasSubscriptionId: subscription.asaasSubscriptionId,
      checkoutPendingSince: subscription.checkoutPendingSince,
    },
    data: { asaasSubscriptionId: null, checkoutPendingSince: claimedAt },
  });
  if (count === 0) throw checkoutConflict();
}

// Deletes at Asaas the checkout this one replaces; when Asaas refuses, the row gets it back and the error goes on.
async function deleteReplacedCheckout(prisma, asaasConfig, httpClient, subscription, claimedAt) {
  if (!subscription.asaasSubscriptionId) return;
  try {
    await deleteAsaasSubscription(asaasConfig, httpClient, subscription.asaasSubscriptionId);
  } catch (error) {
    await attemptCleanup(() =>
      prisma.platformSubscription.updateMany({
        where: ownClaim(subscription, claimedAt),
        data: { asaasSubscriptionId: subscription.asaasSubscriptionId, checkoutPendingSince: subscription.checkoutPendingSince },
      }),
    );
    throw error;
  }
}

// Takes the unpaid checkout off the row, only while the row still holds it; answers whether it did.
async function detachPendingCheckout(prisma, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, asaasSubscriptionId: subscription.asaasSubscriptionId, checkoutPendingSince: { not: null } },
    data: NO_CHECKOUT,
  });
  return count > 0;
}

// Puts a detached checkout back on the row, unless something else was written there meanwhile.
function reattachPendingCheckout(prisma, subscription) {
  const { asaasSubscriptionId, checkoutPendingSince, billingCycle, priceAmount, founderPricing } = subscription;
  return prisma.platformSubscription.updateMany({
    where: { id: subscription.id, asaasSubscriptionId: null, checkoutPendingSince: null },
    data: { asaasSubscriptionId, checkoutPendingSince, billingCycle, priceAmount, founderPricing },
  });
}

/**
 * Drops an unpaid checkout: the row forgets it first, then it is deleted at Asaas (a racing SUBSCRIPTION_DELETED finds no row).
 * @param {object} prisma
 * @param {object} asaasConfig
 * @param {Function} httpClient
 * @param {object} subscription - the row as it was read, still holding the checkout
 * @returns {Promise<boolean>} false when the row no longer held that checkout and nothing was done
 */
export async function releasePendingCheckout(prisma, asaasConfig, httpClient, subscription) {
  if (!(await detachPendingCheckout(prisma, subscription))) return false;
  try {
    await deleteAsaasSubscription(asaasConfig, httpClient, subscription.asaasSubscriptionId);
  } catch (error) {
    await attemptCleanup(() => reattachPendingCheckout(prisma, subscription));
    throw error;
  }
  return true;
}

// Display name Asaas requires for a customer: first and last name, or the email when both are empty.
function customerDisplayName(user) {
  return [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email;
}

// Returns the Asaas customer id of the trainer, creating the customer or sending it a new CPF/CNPJ when needed.
async function ensureBillingCustomer(asaasConfig, httpClient, { trainer, subscription, taxId }) {
  if (!subscription.asaasCustomerId) {
    const customer = await asaasClient.createCustomer(httpClient, asaasConfig, {
      name: customerDisplayName(trainer.user),
      email: trainer.user.email,
      cpfCnpj: taxId,
    });
    return customer.id;
  }
  if (subscription.cpfCnpj !== taxId) {
    await asaasClient.updateCustomer(httpClient, asaasConfig, subscription.asaasCustomerId, { cpfCnpj: taxId });
  }
  return subscription.asaasCustomerId;
}

// Whether the first charge waits for the end of the beta: a BETA trainer who checks out before BETA_END_DATE.
function isFirstChargeDeferred(subscription, now, settings) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && settings.betaEndsAt !== null && now.getTime() < settings.betaEndsAt.getTime();
}

// Works out what the checkout charges and when: founder or list price, today or after the beta grace.
function buildCheckoutTerms(subscription, { tier, billingCycle, now, settings }) {
  const founder = resolveFounderState(subscription, now, settings);
  const price = getPlanPrice(tier, billingCycle, founder.eligible, settings);
  const deferred = isFirstChargeDeferred(subscription, now, settings);
  const firstCharge = deferred ? addDays(settings.betaEndsAt, settings.founderGraceDays) : now;
  return {
    amount: price.amount,
    founderApplied: price.founderApplied,
    firstChargeDate: formatDateForAsaas(firstCharge),
    founderEligibleUntil: founder.active ? subscription.founderEligibleUntil : founder.expiresAt,
  };
}

// Reads the Pix QR code and copy-and-paste code of a charge.
async function loadPixFields(asaasConfig, httpClient, asaasPaymentId) {
  const pix = await asaasClient.getPaymentPixQrCode(httpClient, asaasConfig, asaasPaymentId);
  return { qrCode: pix?.encodedImage ?? null, pixCopyPaste: pix?.payload ?? null };
}

// Builds the payment links of a charge: its invoice page and, for Pix, the QR code and copy-and-paste code.
async function buildPaymentLinks(asaasConfig, httpClient, payment, billingType) {
  if (!payment) return NO_PAYMENT_LINKS;
  const pixFields = billingType === ASAAS_BILLING_TYPES.PIX ? await loadPixFields(asaasConfig, httpClient, payment.id) : {};
  return { ...NO_PAYMENT_LINKS, checkoutUrl: payment.invoiceUrl ?? null, ...pixFields };
}

// Reads the links of the first charge of a new subscription; all null while Asaas has not generated it (deferred charge).
async function loadFirstPaymentLinks(asaasConfig, httpClient, asaasSubscriptionId, billingType) {
  const payments = await asaasClient.listSubscriptionPayments(httpClient, asaasConfig, asaasSubscriptionId);
  return buildPaymentLinks(asaasConfig, httpClient, payments?.data?.[0] ?? null, billingType);
}

// Records a new Asaas subscription on the row as its pending checkout, only while this request still holds the claim.
async function linkClaimedCheckout(prisma, { subscription, customerId, taxId, terms, checkout, now }, asaasSubscriptionId) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownClaim(subscription, now),
    data: {
      asaasCustomerId: customerId,
      asaasSubscriptionId,
      checkoutPendingSince: now,
      billingCycle: checkout.billingCycle,
      priceAmount: terms.amount,
      founderPricing: terms.founderApplied,
      founderEligibleUntil: terms.founderEligibleUntil,
      ...NO_PENDING_CHANGE,
      ...NO_UPGRADE_TO_UNDO,
      cpfCnpj: taxId,
    },
  });
  return count > 0;
}

// Creates the Asaas subscription of a claimed checkout and links it to the row; one that cannot be linked is deleted again.
async function openAsaasSubscription(prisma, asaasConfig, httpClient, opening) {
  const { subscription, customerId, terms, checkout } = opening;
  const asaasSubscription = await asaasClient.createSubscription(httpClient, asaasConfig, {
    customer: customerId,
    billingType: checkout.billingType,
    value: terms.amount,
    nextDueDate: terms.firstChargeDate,
    cycle: checkout.billingCycle,
    description: `Teufit ${checkout.tier} — ${CYCLE_LABELS[checkout.billingCycle]}`,
    externalReference: buildExternalReference(checkout.tier, subscription.trainerId),
  });
  let linked;
  try {
    linked = await linkClaimedCheckout(prisma, opening, asaasSubscription.id);
  } catch (error) {
    await attemptCleanup(() => deleteAsaasSubscription(asaasConfig, httpClient, asaasSubscription.id));
    throw error;
  }
  if (linked) return asaasSubscription;
  await deleteAsaasSubscription(asaasConfig, httpClient, asaasSubscription.id);
  throw checkoutConflict();
}

// Opens the checkout a claim was taken for; when it cannot be opened the claim is released and the error goes on.
async function openClaimedCheckout(prisma, asaasConfig, httpClient, opening) {
  try {
    const customerId = await ensureBillingCustomer(asaasConfig, httpClient, opening);
    return await openAsaasSubscription(prisma, asaasConfig, httpClient, { ...opening, customerId });
  } catch (error) {
    await attemptCleanup(() =>
      prisma.platformSubscription.updateMany({ where: ownClaim(opening.subscription, opening.now), data: NO_CHECKOUT }),
    );
    throw error;
  }
}

// Checkout with platform billing on: CPF/CNPJ, cycle, founder price, deferred first charge and a single open checkout per trainer.
export async function createBillingCheckout(prisma, asaasConfig, httpClient, checkoutInput) {
  const checkout = { ...checkoutInput, billingCycle: checkoutInput.billingCycle ?? ASAAS_CYCLES.MONTHLY };
  validateTierUpgradeable(checkout.tier);
  const trainer = await findTrainerWithUser(prisma, checkout.trainerId);
  const subscription = await ensureSubscriptionRow(prisma, checkout.trainerId);
  if (hasPaidSubscription(subscription)) {
    throw planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE, 'You already have a paid subscription. Change or cancel it instead.');
  }
  const taxId = resolveTaxId(checkout.cpfCnpj, subscription);
  const now = new Date();
  const terms = buildCheckoutTerms(subscription, { tier: checkout.tier, billingCycle: checkout.billingCycle, now, settings: getBillingSettings() });

  await claimCheckout(prisma, subscription, now);
  await deleteReplacedCheckout(prisma, asaasConfig, httpClient, subscription, now);
  const asaasSubscription = await openClaimedCheckout(prisma, asaasConfig, httpClient, { trainer, subscription, taxId, terms, checkout, now });
  const links = await loadFirstPaymentLinks(asaasConfig, httpClient, asaasSubscription.id, checkout.billingType);

  return {
    ...links,
    dueDate: terms.firstChargeDate,
    firstChargeDate: terms.firstChargeDate,
    amount: terms.amount,
    billingCycle: checkout.billingCycle,
    subscriptionId: asaasSubscription.id,
  };
}

// Drops a checkout that was never paid (or a first charge still scheduled): clears the row, then deletes it at Asaas.
export async function cancelPendingCheckout(prisma, asaasConfig, httpClient, subscription) {
  const released = await releasePendingCheckout(prisma, asaasConfig, httpClient, subscription);
  if (!released) throw checkoutConflict();
  return { cancelAtPeriodEnd: false };
}

// Share of the current billing period that is still ahead, between 0 and 1 (1 when the period is unknown).
function remainingPeriodFraction(subscription, now) {
  const periodStart = resolvePeriodStart(subscription);
  const periodEnd = subscription.currentPeriodEnd;
  if (!periodStart || !periodEnd || periodEnd.getTime() <= periodStart.getTime()) return 1;
  const fraction = (periodEnd.getTime() - now.getTime()) / (periodEnd.getTime() - periodStart.getTime());
  return Math.min(1, Math.max(0, fraction));
}

// What the trainer pays per cycle today: the stored price, or the price of the tier when none was stored.
function currentCyclePrice(subscription) {
  if (subscription.priceAmount !== null && subscription.priceAmount !== undefined) return Number(subscription.priceAmount);
  return getPlanPrice(subscription.tier, subscription.billingCycle, subscription.founderPricing).amount;
}

// Mirrors on the stored PENDING renewals of the subscription the price and, where they record one, the tier Asaas just put on its pending charges.
async function repriceStoredPendingRenewals(prisma, subscription, tier, value) {
  const pendingRenewals = { subscriptionId: subscription.id, status: ASAAS_PAYMENT_STATUSES.PENDING, isUpgrade: false };
  await prisma.platformSubscriptionPayment.updateMany({ where: pendingRenewals, data: { amount: value } });
  await prisma.platformSubscriptionPayment.updateMany({ where: { ...pendingRenewals, tier: { not: null } }, data: { tier } });
}

/**
 * Points the Asaas subscription, and the charges it already generated, at a tier and its price, then mirrors that on the stored PENDING renewals.
 * @param {object} prisma
 * @param {object} asaasConfig
 * @param {Function} httpClient
 * @param {{ id: string, trainerId: string, asaasSubscriptionId: string }} subscription
 * @param {string} tier
 * @param {number} value
 * @returns {Promise<void>} rejects with the Asaas error, before any stored row changes, when Asaas refuses the reprice
 */
export async function repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, tier, value) {
  // why: Asaas generates the next charge as soon as the current one is paid, so a reprice that skipped pending charges would renew at the old price.
  await asaasClient.updateSubscription(httpClient, asaasConfig, subscription.asaasSubscriptionId, {
    value,
    externalReference: buildExternalReference(tier, subscription.trainerId),
    updatePendingPayments: true,
  });
  await repriceStoredPendingRenewals(prisma, subscription, tier, value);
}

// Creates the one-off charge of an upgrade with the billing type of the subscription.
async function createUpgradeCharge(asaasConfig, httpClient, { subscription, newTier, amount, now }) {
  const asaasSubscription = await asaasClient.getSubscription(httpClient, asaasConfig, subscription.asaasSubscriptionId);
  const billingType = asaasSubscription?.billingType ?? ASAAS_BILLING_TYPES.PIX;
  const payment = await asaasClient.createPayment(httpClient, asaasConfig, {
    customer: subscription.asaasCustomerId,
    billingType,
    value: amount,
    dueDate: formatDateForAsaas(now),
    description: `Teufit ${newTier} — upgrade proporcional`,
    externalReference: buildUpgradeReference(newTier, subscription.trainerId),
  });
  return { payment, billingType };
}

// Builds the 409 of a tier change that lost its place to another change of the same plan.
function changeConflict() {
  return planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'Your plan changed in the meantime. Reload and try again.');
}

// Where clause of the row while it carries the claim of this tier change and no upgrade charge other than the one this request stored.
function ownChangeClaim(subscription, newTier, storedPaymentId = null) {
  return {
    id: subscription.id,
    tier: subscription.tier,
    asaasSubscriptionId: subscription.asaasSubscriptionId,
    pendingTier: newTier,
    pendingUpgradePaymentId: storedPaymentId,
  };
}

// Marks the tier change as pending only while no other change is, keeping the paid upgrades of the period undoable; the request that loses the race gets 409.
async function claimTierChange(prisma, subscription, newTier) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, tier: subscription.tier, asaasSubscriptionId: subscription.asaasSubscriptionId, pendingTier: null },
    data: { pendingTier: newTier },
  });
  if (count === 0) {
    throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'Another plan change is pending. Cancel it before asking for a new one.');
  }
}

// Deletes at Asaas the unpaid prorated charge of an upgrade; one that Asaas no longer knows counts as deleted.
async function deleteUpgradeCharge(asaasConfig, httpClient, asaasPaymentId) {
  try {
    await asaasClient.deletePayment(httpClient, asaasConfig, asaasPaymentId);
  } catch (error) {
    if (error?.details?.asaasStatus !== ASAAS_NOT_FOUND_STATUS) throw error;
  }
}

/**
 * Deletes at Asaas the charge of a pending upgrade that was dropped without payment, so it can no longer be paid.
 * @param {{ config: object, httpClient: Function } | null} asaas - Asaas access; without it the charge is only reported
 * @param {string | null} asaasPaymentId - the charge id the row stored; nothing happens when it stored none
 * @param {object} logger
 * @returns {Promise<void>} never throws: a failure is logged with the payment id for manual cleanup
 */
export async function dropUnpaidUpgradeCharge(asaas, asaasPaymentId, logger) {
  if (!asaasPaymentId) return;
  const message = '[platform-billing] unpaid upgrade charge could not be deleted; delete it at Asaas by hand';
  if (!asaas) {
    logger.error({ paymentId: asaasPaymentId }, message);
    return;
  }
  try {
    await deleteUpgradeCharge(asaas.config, asaas.httpClient, asaasPaymentId);
  } catch (err) {
    logger.error({ err, paymentId: asaasPaymentId }, message);
  }
}

// Releases the claim of a tier change while the row still carries it; resolves whether it did.
async function releaseChangeClaim(prisma, subscription, newTier, storedPaymentId = null) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownChangeClaim(subscription, newTier, storedPaymentId),
    data: NO_PENDING_CHANGE,
  });
  return count > 0;
}

// Whether the row is still the plan that was read with no change pending: the claim was taken away and nothing replaced it.
async function isPlanLeftWithoutChange(prisma, subscription) {
  const current = await prisma.platformSubscription.findUnique({ where: { id: subscription.id } });
  return (
    current?.tier === subscription.tier &&
    current.asaasSubscriptionId === subscription.asaasSubscriptionId &&
    current.pendingTier === null
  );
}

// Undoes an upgrade that failed half-way: its charge is deleted, the claim released and the Asaas price put back.
async function abandonUpgrade(prisma, asaasConfig, httpClient, { subscription, newTier }, progress) {
  if (progress.payment) await attemptCleanup(() => deleteUpgradeCharge(asaasConfig, httpClient, progress.payment.id));
  const released = await releaseChangeClaim(prisma, subscription, newTier, progress.storedPaymentId);
  if (!progress.repriced) return;
  // why: a claim that is gone means the upgrade was paid (the new price stays), another change took over (its price stays) or the change was cancelled (the old price comes back).
  if (!released && !(await isPlanLeftWithoutChange(prisma, subscription))) return;
  await repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, subscription.tier, currentCyclePrice(subscription));
}

// Schedules a downgrade: the lower tier is claimed as pending, then the next renewals are billed at its price; the tier flips when one is confirmed.
async function scheduleDowngrade(prisma, asaasConfig, httpClient, { subscription, newTier, price }) {
  await claimTierChange(prisma, subscription, newTier);
  try {
    await repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, newTier, price.amount);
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

// Applies a claimed upgrade at once, with no charge: used when the prorated difference is below what Asaas can charge.
async function applyClaimedUpgradeNow(prisma, asaasConfig, httpClient, { subscription, newTier, price }, progress) {
  await repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, newTier, price.amount);
  progress.repriced = true;
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownChangeClaim(subscription, newTier),
    data: {
      tier: newTier,
      ...NO_PENDING_CHANGE,
      priceAmount: price.amount,
      founderPricing: subscription.founderPricing || price.founderApplied,
    },
  });
  if (count === 0) throw changeConflict();
  await reactivateStudentsUpToCap(prisma, subscription.trainerId);
  return { tier: newTier, pendingTier: null, ...NO_PAYMENT_LINKS, amount: 0 };
}

// Charges the prorated difference of a claimed upgrade, reprices the subscription and stores the charge on the row while the claim is still there.
async function chargeClaimedUpgrade(prisma, asaasConfig, httpClient, { subscription, newTier, price, now, amount }, progress) {
  const { payment, billingType } = await createUpgradeCharge(asaasConfig, httpClient, { subscription, newTier, amount, now });
  progress.payment = payment;
  await repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, newTier, price.amount);
  progress.repriced = true;
  const { count } = await prisma.platformSubscription.updateMany({
    where: ownChangeClaim(subscription, newTier),
    data: { pendingUpgradePaymentId: payment.id, founderPricing: subscription.founderPricing || price.founderApplied },
  });
  if (count === 0) throw changeConflict();
  progress.storedPaymentId = payment.id;
  const links = await buildPaymentLinks(asaasConfig, httpClient, payment, billingType);
  return { tier: subscription.tier, pendingTier: newTier, ...links, amount };
}

// Throws 409 when the paid period is already over: there is no remaining share to prorate until the renewal is confirmed.
function assertPeriodStillRunning(subscription, now) {
  const { currentPeriodEnd } = subscription;
  if (!currentPeriodEnd || currentPeriodEnd.getTime() > now.getTime()) return;
  throw planError(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED, 'The paid period is over. Wait for the renewal to be confirmed before upgrading.');
}

// Prorated difference an upgrade charges for the rest of the paid period; throws 409 once the period is over.
function proratedUpgradeAmount({ subscription, price, now }) {
  assertPeriodStillRunning(subscription, now);
  const difference = price.amount - currentCyclePrice(subscription);
  return roundMoney(difference * remainingPeriodFraction(subscription, now));
}

// Whether a prorated difference is charged; Asaas refuses charges below its minimum, so a smaller one is waived.
function isChargeable(amount) {
  return amount >= ASAAS_MINIMUM_CHARGE;
}

// Starts an upgrade: charges the prorated difference now and the tier flips when that charge is confirmed; a difference too small to charge is applied at once.
async function scheduleUpgrade(prisma, asaasConfig, httpClient, change) {
  const { subscription, newTier } = change;
  const amount = proratedUpgradeAmount(change);

  await claimTierChange(prisma, subscription, newTier);
  const progress = { payment: null, repriced: false, storedPaymentId: null };
  try {
    if (!isChargeable(amount)) return await applyClaimedUpgradeNow(prisma, asaasConfig, httpClient, change, progress);
    return await chargeClaimedUpgrade(prisma, asaasConfig, httpClient, { ...change, amount }, progress);
  } catch (error) {
    await attemptCleanup(() => abandonUpgrade(prisma, asaasConfig, httpClient, change, progress));
    throw error;
  }
}

// Builds the 409 of a pending change that a payment or another request changed while this one was undoing it.
function pendingChangeConflict() {
  return planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT, 'Your plan changed in the meantime. Reload and try again.');
}

// Puts a pending change back on the row after its undo failed at Asaas, only while nothing else changed the plan; a charge already deleted is not restored.
async function restorePendingChange(prisma, subscription, pendingUpgradePaymentId) {
  await prisma.platformSubscription.updateMany({
    where: { id: subscription.id, tier: subscription.tier, asaasSubscriptionId: subscription.asaasSubscriptionId, ...NO_PENDING_CHANGE },
    data: { pendingTier: subscription.pendingTier, pendingUpgradePaymentId },
  });
}

// Undoes a scheduled change: the row drops it only while it still carries the change that was read (409 otherwise), then the upgrade charge is deleted and the Asaas subscription goes back to the current tier and price.
async function cancelPendingChange(prisma, asaasConfig, httpClient, subscription) {
  const { pendingTier, pendingUpgradePaymentId } = subscription;
  if (!(await releaseChangeClaim(prisma, subscription, pendingTier, pendingUpgradePaymentId))) throw pendingChangeConflict();
  let chargeStillPayable = pendingUpgradePaymentId;
  try {
    if (pendingUpgradePaymentId) await deleteUpgradeCharge(asaasConfig, httpClient, pendingUpgradePaymentId);
    chargeStillPayable = null;
    await repriceAsaasSubscription(prisma, asaasConfig, httpClient, subscription, subscription.tier, currentCyclePrice(subscription));
  } catch (error) {
    // why: Asaas still bills the pending tier, so the row takes the change back and the trainer can ask to keep the plan again.
    await attemptCleanup(() => restorePendingChange(prisma, subscription, chargeStillPayable));
    throw error;
  }
  return { tier: subscription.tier, pendingTier: null };
}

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
  assertBilledTier(subscription);
  assertChangeAllowed(subscription, newTier);
  if (isSameTier(subscription.tier, newTier) && !subscription.pendingTier) throwAlreadyOnTier();
  return subscription;
}

// Terms of a change to another tier: the new tier's price for the cycle of the plan, founder price included when it applies.
function buildTierChange(subscription, newTier, now) {
  const founderEligible = subscription.founderPricing || resolveFounderState(subscription, now).eligible;
  const price = getPlanPrice(newTier, subscription.billingCycle, founderEligible);
  return { subscription, newTier, price, now };
}

// Tier change with platform billing on: an upgrade is paid pro rata first, a downgrade waits for the next renewal.
export async function changeBillingTier(prisma, asaasConfig, httpClient, trainerId, newTier) {
  const subscription = await readChangeablePlan(prisma, trainerId, newTier);
  if (isSameTier(subscription.tier, newTier)) return cancelPendingChange(prisma, asaasConfig, httpClient, subscription);
  const change = buildTierChange(subscription, newTier, new Date());
  if (isTierUpgrade(subscription.tier, newTier)) return scheduleUpgrade(prisma, asaasConfig, httpClient, change);
  return scheduleDowngrade(prisma, asaasConfig, httpClient, change);
}

/**
 * Previews what POST /trainer/platform-plan/change would do, with its guards and its amount, without calling Asaas or writing anything.
 * @param {object} prisma
 * @param {string} trainerId
 * @param {string} newTier
 * @param {Date} [now]
 * @returns {Promise<{ tier: string, kind: string, amount: number | null, effectiveAt: string | null }>} `amount` is the prorated charge of an
 *   upgrade (0 when it is waived), null for a downgrade; `effectiveAt` is the São Paulo day the change is paid or takes effect
 */
export async function previewBillingTierChange(prisma, trainerId, newTier, now = new Date()) {
  const subscription = await readChangeablePlan(prisma, trainerId, newTier);
  // why: asking for the current tier undoes the pending change; there is no upgrade or downgrade to preview, so it answers as POST /change does without one.
  if (isSameTier(subscription.tier, newTier)) throwAlreadyOnTier();
  const change = buildTierChange(subscription, newTier, now);
  if (!isTierUpgrade(subscription.tier, newTier)) {
    return { tier: newTier, kind: TIER_CHANGE_KINDS.DOWNGRADE, amount: null, effectiveAt: formatDateOnly(subscription.currentPeriodEnd) };
  }
  const amount = proratedUpgradeAmount(change);
  return { tier: newTier, kind: TIER_CHANGE_KINDS.UPGRADE, amount: isChargeable(amount) ? amount : 0, effectiveAt: formatDateForAsaas(now) };
}
