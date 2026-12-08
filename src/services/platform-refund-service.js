/**
 * Platform Refund Service
 *
 * What a refunded or charged-back platform payment takes away, shared by the Asaas webhook and by the
 * cancellation inside the 7-day guarantee: a paid tier falls to FREE, a BETA row loses the plan it bought
 * early, and a refunded upgrade charge puts the plan back on the tier the period started on.
 *
 * All functions accept prisma first (DI); `asaas` is `{ config, httpClient }` or null.
 */

import { AppError } from '../errors/app-error.js';
import {
  ASAAS_MONEY_GONE_STATUSES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_UNLINK_DATA,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  isPurchasableTier,
} from '../constants/platform-plan.js';
import * as asaasClient from '../billing/asaas-client.js';
import { resolvePeriodStart } from '../helpers/platform-billing.js';
import {
  downgradeSubscriptionToFree,
  enforceStudentCapAfterDowngrade,
  holdsRevocablePlan,
  isBetaWithPaidPlanWaiting,
} from './platform-plan-service.js';
import { deleteAsaasSubscription, dropUnpaidUpgradeCharge, repriceAsaasSubscription } from './platform-checkout-service.js';

const UTC_DAY_LENGTH = 10;

// Row data of a plan that is no longer billed: no cycle, no price, no pending change and no upgrade to undo.
export const NO_BILLING_TERMS = Object.freeze({
  billingCycle: null,
  priceAmount: null,
  pendingTier: null,
  pendingUpgradePaymentId: null,
  ...NO_UPGRADE_TO_UNDO,
});

// Row data of a BETA plan whose early-paid first charge was revoked: the bought plan, its period and its Asaas link are gone; the tier stays.
const NO_BOUGHT_PLAN = Object.freeze({
  ...ASAAS_UNLINK_DATA,
  ...NO_BILLING_TERMS,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  founderPricing: false,
});

// Formats an instant as its UTC day, so due dates and period starts compare by day.
export function utcDay(date) {
  return new Date(date).toISOString().slice(0, UTC_DAY_LENGTH);
}

// Parses the due date of an Asaas payment; a missing or malformed one counts as today.
export function parseDueDate(rawDueDate) {
  if (rawDueDate) {
    const parsed = new Date(rawDueDate);
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

// Finds the row that holds the given Asaas subscription, or null.
export async function findSubscriptionByAsaasId(prisma, asaasSubscriptionId) {
  if (!asaasSubscriptionId) return null;
  return prisma.platformSubscription.findFirst({
    where: { asaasSubscriptionId },
  });
}

// Where clause of the row while it still holds the paid Asaas subscription that was read.
export function stillOnPaidSubscription(platformSubscription) {
  return { id: platformSubscription.id, asaasSubscriptionId: platformSubscription.asaasSubscriptionId, checkoutPendingSince: null };
}

// Deletes the subscription at Asaas when the caller gave an Asaas client; a failure never stops the caller and is logged for manual deletion.
export async function deleteAsaasSubscriptionQuietly(asaas, asaasSubscriptionId, logger) {
  if (!asaas || !asaasSubscriptionId) return;
  try {
    await deleteAsaasSubscription(asaas.config, asaas.httpClient, asaasSubscriptionId);
  } catch (err) {
    logger.error(
      { err, event: PLATFORM_BILLING_LOG_EVENTS.SUBSCRIPTION_NOT_DELETED, asaasSubscriptionId },
      '[asaas-webhook] could not delete the Asaas subscription of a revoked plan; delete it at Asaas by hand',
    );
  }
}

// Whether a charge due on the given date pays the billing period the subscription is in.
function belongsToCurrentPeriod(platformSubscription, dueDate) {
  const periodStart = resolvePeriodStart(platformSubscription);
  if (!periodStart || !dueDate) return true;
  return utcDay(dueDate) >= utcDay(periodStart);
}

// Finds the subscription a charge belongs to: through its stored payment row, or through the Asaas subscription id.
async function findSubscriptionOfPayment(prisma, payment, paymentRow) {
  const platformSubscription = paymentRow
    ? await prisma.platformSubscription.findUnique({ where: { id: paymentRow.subscriptionId } })
    : await findSubscriptionByAsaasId(prisma, payment.subscription);
  return { platformSubscription, dueDate: paymentRow?.dueDate ?? (payment.dueDate ? parseDueDate(payment.dueDate) : null) };
}

// Moves a paid tier whose payment of the current period was refunded or charged back to FREE and deletes its Asaas subscription.
async function revokePaidTier(prisma, platformSubscription, payment, logger, asaas) {
  await downgradeSubscriptionToFree(prisma, platformSubscription, { releaseAsaasLink: true });
  await dropUnpaidUpgradeCharge(asaas, platformSubscription.pendingUpgradePaymentId, logger);
  await deleteAsaasSubscriptionQuietly(asaas, platformSubscription.asaasSubscriptionId, logger);
  logger.info(
    { paymentId: payment.id, trainerId: platformSubscription.trainerId },
    '[asaas-webhook] payment of the current period revoked — downgraded to FREE',
  );
}

// Revokes the paid tier the billing job started on a BETA row between the read and the write of a revoked early payment; any other change leaves the row as is. Answers whether a plan was revoked.
async function revokePlanStartedMeanwhile(prisma, readSubscription, payment, logger, asaas) {
  const currentSubscription = await prisma.platformSubscription.findUnique({ where: { id: readSubscription.id } });
  const startedOnSameSubscription =
    Boolean(currentSubscription) &&
    isPurchasableTier(currentSubscription.tier) &&
    currentSubscription.asaasSubscriptionId === readSubscription.asaasSubscriptionId;
  if (!startedOnSameSubscription) {
    logger.info(
      { paymentId: payment.id, trainerId: readSubscription.trainerId },
      '[asaas-webhook] early payment of a BETA plan revoked — the plan changed meanwhile, row left as is',
    );
    return false;
  }
  await revokePaidTier(prisma, currentSubscription, payment, logger, asaas);
  return true;
}

// Takes the bought plan off a BETA row whose early payment was refunded or charged back, only while the row still holds that Asaas subscription; the row stays BETA. Answers whether a plan was revoked.
async function revokeBoughtPlanOfBeta(prisma, platformSubscription, payment, logger, asaas) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { ...stillOnPaidSubscription(platformSubscription), tier: PLATFORM_PLAN_TIERS.BETA },
    data: NO_BOUGHT_PLAN,
  });
  if (count === 0) return revokePlanStartedMeanwhile(prisma, platformSubscription, payment, logger, asaas);
  await deleteAsaasSubscriptionQuietly(asaas, platformSubscription.asaasSubscriptionId, logger);
  logger.info(
    { paymentId: payment.id, trainerId: platformSubscription.trainerId },
    '[asaas-webhook] early payment of a BETA plan revoked — bought plan removed, BETA kept',
  );
  return true;
}

// Whether the charge was generated by the Asaas subscription the row holds today (a charge of an older subscription pays for nothing the row has).
function isChargeOfHeldSubscription(platformSubscription, payment) {
  return Boolean(payment.subscription) && payment.subscription === platformSubscription.asaasSubscriptionId;
}

// Why a revoked payment takes no plan away, or null when it does: it must pay the current period of the Asaas subscription the row holds.
function revocationRefusal(platformSubscription, payment, dueDate) {
  if (!isChargeOfHeldSubscription(platformSubscription, payment)) return 'payment of another Asaas subscription revoked — plan kept';
  if (!belongsToCurrentPeriod(platformSubscription, dueDate)) return 'payment of a previous period revoked — tier kept';
  return null;
}

/**
 * Revokes what a refunded or charged-back payment of the current period paid for: a paid tier falls to FREE, a BETA row loses the plan it bought early.
 * @param {object} prisma
 * @param {{ id: string, subscription?: string, dueDate?: string }} payment - the Asaas payment (id and the Asaas subscription that generated it)
 * @param {object | null} paymentRow - the stored row as it was before this refund was recorded
 * @param {object} logger
 * @param {{ config: object, httpClient: Function } | null} asaas
 * @returns {Promise<boolean>} whether a plan was taken away
 */
export async function revokeCurrentPeriod(prisma, payment, paymentRow, logger, asaas) {
  if (paymentRow?.status === ASAAS_PAYMENT_STATUSES.REFUNDED) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] payment already refunded before this event — nothing revoked again');
    return false;
  }
  const { platformSubscription, dueDate } = await findSubscriptionOfPayment(prisma, payment, paymentRow);
  if (!platformSubscription || !holdsRevocablePlan(platformSubscription)) return false;
  const refusal = revocationRefusal(platformSubscription, payment, dueDate);
  if (refusal) {
    logger.info({ paymentId: payment.id }, `[asaas-webhook] ${refusal}`);
    return false;
  }
  if (isBetaWithPaidPlanWaiting(platformSubscription)) {
    return revokeBoughtPlanOfBeta(prisma, platformSubscription, payment, logger, asaas);
  }
  await revokePaidTier(prisma, platformSubscription, payment, logger, asaas);
  return true;
}

// Puts the row back on the tier and price the period started on, dropping any pending change, only while it still remembers this charge.
async function restoreTierBeforeUpgrade(prisma, platformSubscription, payment) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      ...stillOnPaidSubscription(platformSubscription),
      upgradedFromTier: { not: null },
      upgradePaymentIds: { has: payment.id },
    },
    data: {
      tier: platformSubscription.upgradedFromTier,
      priceAmount: platformSubscription.upgradedFromPrice,
      pendingTier: null,
      pendingUpgradePaymentId: null,
      ...NO_UPGRADE_TO_UNDO,
    },
  });
  return count > 0;
}

// Points the Asaas subscription, the renewals it already generated and their stored rows at the given tier and price; answers null when it did, or why it could not (never throws).
async function attemptReprice(prisma, asaas, platformSubscription, tier, value) {
  if (!asaas) return { reason: 'no Asaas client was given' };
  try {
    await repriceAsaasSubscription(prisma, asaas.config, asaas.httpClient, platformSubscription, tier, value);
    return null;
  } catch (err) {
    return { err };
  }
}

// Bills the next renewals at the price the period started on; a failure never throws and is logged so the price is fixed at Asaas by hand.
async function repriceAfterUpgradeUndone(prisma, asaas, platformSubscription, payment, logger) {
  const previousTier = platformSubscription.upgradedFromTier;
  const previousPrice = Number(platformSubscription.upgradedFromPrice);
  const failure = await attemptReprice(prisma, asaas, platformSubscription, previousTier, previousPrice);
  if (failure === null) return;
  logger.error(
    {
      ...failure,
      event: PLATFORM_BILLING_LOG_EVENTS.REPRICE_FAILED,
      paymentId: payment.id,
      subscriptionId: platformSubscription.id,
      asaasSubscriptionId: platformSubscription.asaasSubscriptionId,
      trainerId: platformSubscription.trainerId,
      tier: previousTier,
      value: previousPrice,
    },
    '[asaas-webhook] upgrade undone but the Asaas subscription kept the upgraded price; set the price of the tier at Asaas by hand',
  );
}

/**
 * Undoes the paid upgrades of the period when any of their charges is revoked: back to the starting tier and price, never FREE.
 * @param {object} prisma
 * @param {{ id: string }} payment - the Asaas payment that was refunded or charged back
 * @param {object} logger
 * @param {{ config: object, httpClient: Function } | null} asaas
 * @returns {Promise<boolean>} whether a plan remembered this charge as one of its upgrades (the event needs no further handling)
 */
export async function undoRefundedUpgrade(prisma, payment, logger, asaas) {
  const platformSubscription = await prisma.platformSubscription.findFirst({ where: { upgradePaymentIds: { has: payment.id } } });
  if (!platformSubscription || !isPurchasableTier(platformSubscription.upgradedFromTier)) return false;
  const logContext = { paymentId: payment.id, trainerId: platformSubscription.trainerId, tier: platformSubscription.upgradedFromTier };
  if (!(await restoreTierBeforeUpgrade(prisma, platformSubscription, payment))) {
    logger.info(logContext, '[asaas-webhook] upgrade charge revoked — the plan changed meanwhile, row left as is');
    return true;
  }
  await dropUnpaidUpgradeCharge(asaas, platformSubscription.pendingUpgradePaymentId, logger);
  await enforceStudentCapAfterDowngrade(prisma, platformSubscription.trainerId);
  await repriceAfterUpgradeUndone(prisma, asaas, platformSubscription, payment, logger);
  logger.info(logContext, '[asaas-webhook] upgrade charge revoked — plan back on the tier the period started on');
  return true;
}

// Builds the AppError of a PLATFORM_PLAN_ERRORS definition.
function planError(definition, message) {
  return new AppError({ httpStatus: definition.status, error: definition.code, messageCode: definition.messageCode, message });
}

// Marks the payment row REFUNDED only while it is CONFIRMED, so two requests never refund the same payment; the one that loses gets 409.
async function claimRefund(prisma, paymentRow) {
  const { count } = await prisma.platformSubscriptionPayment.updateMany({
    where: { asaasPaymentId: paymentRow.asaasPaymentId, status: ASAAS_PAYMENT_STATUSES.CONFIRMED },
    data: { status: ASAAS_PAYMENT_STATUSES.REFUNDED },
  });
  if (count === 0) throw planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT, 'Your plan changed in the meantime. Reload and try again.');
}

// Puts a claimed payment row back to CONFIRMED.
async function releaseRefundClaim(prisma, paymentRow) {
  await prisma.platformSubscriptionPayment.updateMany({
    where: { asaasPaymentId: paymentRow.asaasPaymentId, status: ASAAS_PAYMENT_STATUSES.REFUNDED },
    data: { status: ASAAS_PAYMENT_STATUSES.CONFIRMED },
  });
}

// Reads the payment back from Asaas and answers whether its money already left or is leaving; a failed read answers false and is logged for a check by hand.
async function isMoneyGoneAtAsaas(asaas, paymentRow, logger) {
  try {
    const payment = await asaasClient.getPayment(asaas.httpClient, asaas.config, paymentRow.asaasPaymentId);
    return ASAAS_MONEY_GONE_STATUSES.includes(payment?.status);
  } catch (err) {
    logger.error(
      { err, event: PLATFORM_BILLING_LOG_EVENTS.REFUND_UNVERIFIED, paymentId: paymentRow.asaasPaymentId },
      '[platform-billing] guarantee refund call failed and the payment could not be read back; check the payment at Asaas by hand',
    );
    return false;
  }
}

// Asks Asaas for the refund of a claimed payment; when the call fails and the payment is not refunded at Asaas, the row goes back to CONFIRMED and 502 refundFailed is thrown without the Asaas answer.
async function requestClaimedRefund(prisma, asaas, paymentRow, logger) {
  try {
    await asaasClient.refundPayment(asaas.httpClient, asaas.config, paymentRow.asaasPaymentId);
  } catch (err) {
    if (await isMoneyGoneAtAsaas(asaas, paymentRow, logger)) {
      logger.warn({ err, paymentId: paymentRow.asaasPaymentId }, '[platform-billing] guarantee refund call failed but Asaas shows the money gone; plan removed');
      return;
    }
    await releaseRefundClaim(prisma, paymentRow);
    logger.warn({ err, paymentId: paymentRow.asaasPaymentId }, '[platform-billing] Asaas refused the refund of the guarantee; payment kept CONFIRMED');
    throw planError(PLATFORM_PLAN_ERRORS.REFUND_FAILED, 'The refund could not be requested right now. Try again shortly.');
  }
}

// Takes away the plan a refunded payment paid for; once the money moved a failure never throws and is logged so the plan is removed by hand.
async function revokeRefundedPlan(prisma, asaas, subscription, paymentRow, logger) {
  const payment = { id: paymentRow.asaasPaymentId, subscription: subscription.asaasSubscriptionId };
  const logContext = {
    event: PLATFORM_BILLING_LOG_EVENTS.REFUND_NOT_REVOKED,
    paymentId: payment.id,
    subscriptionId: subscription.id,
    asaasSubscriptionId: subscription.asaasSubscriptionId,
    trainerId: subscription.trainerId,
  };
  const message = '[platform-billing] guarantee refund accepted by Asaas but the plan was not taken away; remove the plan and its Asaas subscription by hand';
  try {
    const revoked = await revokeCurrentPeriod(prisma, payment, paymentRow, logger, asaas);
    if (!revoked) logger.error(logContext, message);
  } catch (err) {
    logger.error({ ...logContext, err }, message);
  }
}

/**
 * Refunds the first payment of a plan under the 7-day guarantee and takes the plan away, as the PAYMENT_REFUNDED webhook would.
 * @param {object} prisma
 * @param {{ config: object, httpClient: Function }} asaas
 * @param {{ subscription: object, paymentRow: object }} refund - the row of the plan and its CONFIRMED first payment, as they were read
 * @param {object} logger
 * @returns {Promise<void>} throws 409 when another request refunded the payment first and 502 refundFailed when Asaas refuses
 */
export async function refundUnderGuarantee(prisma, asaas, { subscription, paymentRow }, logger) {
  await claimRefund(prisma, paymentRow);
  await requestClaimedRefund(prisma, asaas, paymentRow, logger);
  await revokeRefundedPlan(prisma, asaas, subscription, paymentRow, logger);
}
