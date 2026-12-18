/**
 * Asaas Subscription Service
 *
 * Domain-level functions that coordinate between:
 *   - PlatformSubscription (DB)
 *   - Asaas API (billing provider)
 *   - platform-plan-service (gating)
 *
 * All functions use dependency injection for prisma and asaas client.
 */

import { AppError } from '../errors/app-error.js';
import {
  PLAN_PRICES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  isSameTier,
  isTierUpgrade,
} from '../constants/platform-plan.js';
import {
  getTrainerPlan,
  enforceStudentCapAfterDowngrade,
  reactivateStudentsUpToCap,
  resolveGuarantee,
} from './platform-plan-service.js';
import { refundUnderGuarantee } from './platform-refund-service.js';
import * as asaasClient from '../billing/asaas-client.js';
import { isBillingEnabledForTrainer } from '../helpers/platform-billing.js';
import {
  assertHasPaidSubscription,
  buildExternalReference,
  findTrainerWithUser,
  formatDateForAsaas,
  parseTierFromExternalReference,
  requireActiveSubscription,
  validateTierUpgradeable,
} from './asaas-subscription-shared.js';
import { cancelPendingCheckout, changeBillingTier, createBillingCheckout } from './platform-checkout-service.js';

const FREE_TIER = PLATFORM_PLAN_TIERS.FREE;

/**
 * Returns the PlatformSubscription row for a trainer.
 * If none exists, returns a virtual FREE subscription.
 */
export async function getTrainerSubscription(prisma, trainerId) {
  const subscription = await prisma.platformSubscription.findUnique({
    where: { trainerId },
  });
  return subscription;
}

/**
 * Returns or creates an Asaas customer for the trainer.
 * Caches the asaasCustomerId on the PlatformSubscription row.
 */
export async function createOrGetAsaasCustomer(prisma, asaasConfig, httpClient, trainer) {
  const subscription = await prisma.platformSubscription.findUnique({
    where: { trainerId: trainer.id },
  });

  if (subscription?.asaasCustomerId) {
    return asaasClient.getCustomer(httpClient, asaasConfig, subscription.asaasCustomerId);
  }

  // User has no `name` column — build a display name from first/last, falling back to
  // email so Asaas (which requires a non-empty customer name) never gets undefined.
  const displayName =
    [trainer.user.firstName, trainer.user.lastName].filter(Boolean).join(' ') ||
    trainer.user.email;

  const asaasCustomer = await asaasClient.createCustomer(httpClient, asaasConfig, {
    name: displayName,
    email: trainer.user.email,
  });

  if (subscription) {
    await prisma.platformSubscription.update({
      where: { trainerId: trainer.id },
      data: { asaasCustomerId: asaasCustomer.id },
    });
  } else {
    await prisma.platformSubscription.create({
      data: {
        trainerId: trainer.id,
        tier: FREE_TIER,
        status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
        asaasCustomerId: asaasCustomer.id,
      },
    });
  }

  return asaasCustomer;
}

// Starts the checkout of a paid tier; the tier only flips on the PAYMENT_CONFIRMED webhook.
export async function createCheckout(prisma, asaasConfig, httpClient, checkout) {
  if (await isBillingEnabledForTrainer(prisma, checkout.trainerId)) return createBillingCheckout(prisma, asaasConfig, httpClient, checkout);
  return createLegacyCheckout(prisma, asaasConfig, httpClient, checkout);
}

// Checkout as it works with platform billing off: monthly, list price, link taken from the subscription object.
async function createLegacyCheckout(prisma, asaasConfig, httpClient, { trainerId, tier, billingType }) {
  validateTierUpgradeable(tier);

  const trainer = await findTrainerWithUser(prisma, trainerId);

  const { tier: currentTier } = await getTrainerPlan(prisma, trainerId);
  if (isSameTier(currentTier, tier)) {
    throw new AppError({
      httpStatus: 409,
      error: 'ALREADY_ON_TIER',
      messageCode: 'platformPlan.alreadyOnTier',
      message: 'You are already on this plan.',
    });
  }

  const asaasCustomer = await createOrGetAsaasCustomer(prisma, asaasConfig, httpClient, trainer);

  const price = PLAN_PRICES[tier].monthly;
  const nextDueDate = formatDateForAsaas(new Date());
  const externalReference = buildExternalReference(tier, trainerId);

  const asaasSubscription = await asaasClient.createSubscription(httpClient, asaasConfig, {
    customer: asaasCustomer.id,
    billingType,
    value: price,
    nextDueDate,
    cycle: ASAAS_CYCLES.MONTHLY,
    description: `Teufit ${tier} — Mensal`,
    externalReference,
  });

  await prisma.platformSubscription.update({
    where: { trainerId },
    data: { asaasSubscriptionId: asaasSubscription.id, checkoutPendingSince: new Date() },
  });

  return {
    checkoutUrl: asaasSubscription.invoiceUrl ?? null,
    qrCode: asaasSubscription.qrCode ?? null,
    dueDate: nextDueDate,
    amount: price,
    subscriptionId: asaasSubscription.id,
  };
}

// Stores the scheduled cancellation; with platform billing on (`billed`) only while the row still is the paid plan that was read, else 409.
async function storeCancellation(prisma, trainerId, subscription, billed) {
  if (!billed) {
    await prisma.platformSubscription.update({
      where: { trainerId },
      data: { cancelAtPeriodEnd: true },
    });
    return;
  }
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      id: subscription.id,
      tier: subscription.tier,
      asaasSubscriptionId: subscription.asaasSubscriptionId,
      checkoutPendingSince: null,
    },
    data: { cancelAtPeriodEnd: true },
  });
  if (count > 0) return;
  const { code, messageCode, status } = PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT;
  throw new AppError({
    httpStatus: status,
    error: code,
    messageCode,
    message: 'Your plan changed in the meantime. Reload and try again.',
  });
}

// Stores the scheduled cancellation and tells Asaas to stop billing at the next cycle; `billed` says whether platform billing is on for the trainer.
async function scheduleCancellation(prisma, asaasConfig, httpClient, subscription, billed) {
  await storeCancellation(prisma, subscription.trainerId, subscription, billed);
  await asaasClient.cancelSubscriptionAtNextCycle(httpClient, asaasConfig, subscription.asaasSubscriptionId);
}

// Cancellation with platform billing on: an unpaid checkout is dropped, a plan inside the 7-day guarantee is refunded and ends now, any other is scheduled.
async function cancelBilledPlan(prisma, asaas, subscription, logger) {
  if (subscription.asaasSubscriptionId && subscription.checkoutPendingSince) {
    return cancelPendingCheckout(prisma, asaas.config, asaas.httpClient, subscription);
  }
  assertHasPaidSubscription(subscription);
  const guarantee = await resolveGuarantee(prisma, subscription);
  if (guarantee.eligible) {
    await refundUnderGuarantee(prisma, asaas, { subscription, paymentRow: guarantee.payment }, logger);
    return { cancelAtPeriodEnd: false, refunded: true };
  }
  await scheduleCancellation(prisma, asaas.config, asaas.httpClient, subscription, true);
  return { cancelAtPeriodEnd: true, refunded: false };
}

/**
 * Cancels the plan: scheduled for the end of the paid period, or at once with a refund inside the 7-day guarantee (platform billing on).
 * @param {object} prisma
 * @param {object} asaasConfig
 * @param {Function} httpClient
 * @param {string} trainerId
 * @param {object} [logger] - defaults to console
 * @returns {Promise<{ cancelAtPeriodEnd: boolean, refunded?: boolean }>}
 */
export async function cancelAtPeriodEnd(prisma, asaasConfig, httpClient, trainerId, logger = console) {
  const subscription = await requireActiveSubscription(prisma, trainerId);
  if (await isBillingEnabledForTrainer(prisma, trainerId)) {
    return cancelBilledPlan(prisma, { config: asaasConfig, httpClient }, subscription, logger);
  }
  assertHasPaidSubscription(subscription);
  await scheduleCancellation(prisma, asaasConfig, httpClient, subscription, false);
  return { cancelAtPeriodEnd: true };
}

// Upgrades or downgrades the paid tier: prorated and scheduled with platform billing on, immediate with it off.
export async function changeTier(prisma, asaasConfig, httpClient, trainerId, newTier) {
  if (await isBillingEnabledForTrainer(prisma, trainerId)) return changeBillingTier(prisma, asaasConfig, httpClient, trainerId, newTier);
  return changeTierLegacy(prisma, asaasConfig, httpClient, trainerId, newTier);
}

// Tier change as it works with platform billing off: the tier flips at once, with no charge for the difference.
async function changeTierLegacy(prisma, asaasConfig, httpClient, trainerId, newTier) {
  validateTierUpgradeable(newTier);

  const { tier: currentTier } = await getTrainerPlan(prisma, trainerId);
  if (isSameTier(currentTier, newTier)) {
    throw new AppError({
      httpStatus: 409,
      error: 'ALREADY_ON_TIER',
      messageCode: 'platformPlan.alreadyOnTier',
      message: 'You are already on this plan.',
    });
  }

  const subscription = await requireActiveSubscription(prisma, trainerId);
  assertHasPaidSubscription(subscription);
  const isDowngrade = !isTierUpgrade(currentTier, newTier);

  await asaasClient.updateSubscription(httpClient, asaasConfig, subscription.asaasSubscriptionId, {
    value: PLAN_PRICES[newTier].monthly,
    externalReference: buildExternalReference(newTier, trainerId),
  });

  await prisma.platformSubscription.update({
    where: { trainerId },
    data: { tier: newTier },
  });

  if (isDowngrade) {
    await enforceStudentCapAfterDowngrade(prisma, trainerId);
  } else {
    await reactivateStudentsUpToCap(prisma, trainerId);
  }

  return { tier: newTier };
}

export { parseTierFromExternalReference };
