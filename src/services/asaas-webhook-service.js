/**
 * Asaas Webhook Service
 *
 * Handles incoming Asaas webhook events and updates PlatformSubscription state.
 *
 * Idempotency: payment events are skipped if the asaasPaymentId is already
 * in the desired final state.
 *
 * All functions accept prisma as first argument (DI). The logger is optional
 * and defaults to console.
 */

import {
  ASAAS_WEBHOOK_EVENTS,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PLATFORM_PLAN_TIERS,
  PURCHASABLE_TIERS,
  ASAAS_UNLINK_DATA,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_BILLING_LOG_EVENTS,
  isPurchasableTier,
  isTierUpgrade,
} from '../constants/platform-plan.js';
import {
  downgradeSubscriptionToFree,
  enforceStudentCapAfterDowngrade,
  reactivateStudentsUpToCap,
} from './platform-plan-service.js';
import { parseTierFromExternalReference } from './asaas-subscription-shared.js';
import { dropUnpaidUpgradeCharge, parseUpgradeReference } from './platform-checkout-service.js';
import {
  NO_BILLING_TERMS,
  deleteAsaasSubscriptionQuietly,
  findSubscriptionByAsaasId,
  parseDueDate,
  revokeCurrentPeriod,
  stillOnPaidSubscription,
  undoRefundedUpgrade,
  utcDay,
} from './platform-refund-service.js';
import { addBillingCycle, getPlanPrice, isBillingEnabledForTrainer, isBillingEnabledForTrainerOf, isBillingSwitchedOn } from '../helpers/platform-billing.js';

const FREE_TIER = PLATFORM_PLAN_TIERS.FREE;
/**
 * Main dispatcher — routes events to their specific handlers.
 * Returns false if the event type is unrecognized (caller should still 200).
 */
export async function handleWebhookEvent(prisma, event, logger = console, asaas = null) {
  const { event: eventType, payment, subscription } = event;

  if (isBillingOnlyEvent(eventType)) return handleBillingOnlyEvent(prisma, event, logger, asaas);

  switch (eventType) {
    case ASAAS_WEBHOOK_EVENTS.PAYMENT_CREATED:
      await handlePaymentCreated(prisma, payment, logger);
      break;

    case ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED:
    case ASAAS_WEBHOOK_EVENTS.PAYMENT_RECEIVED:
      await handlePaymentConfirmed(prisma, payment, logger, asaas);
      break;

    case ASAAS_WEBHOOK_EVENTS.PAYMENT_OVERDUE:
      await handlePaymentOverdue(prisma, payment, logger);
      break;

    case ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED:
      await handleRefundEvent(prisma, event, logger, asaas);
      break;

    case ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_CREATED:
      logger.info({ subscriptionId: subscription?.id }, '[asaas-webhook] SUBSCRIPTION_CREATED — no-op');
      break;

    case ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_DELETED:
      await handleSubscriptionDeleted(prisma, subscription, logger, asaas);
      break;

    case ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_UPDATED:
      logger.info({ subscriptionId: subscription?.id }, '[asaas-webhook] SUBSCRIPTION_UPDATED — no-op');
      break;

    default:
      logger.warn({ eventType }, '[asaas-webhook] Unrecognized event type — ignoring');
      return false;
  }

  return true;
}

// ─── Event handlers ────────────────────────────────────────────────────────────

const UNPAID_PAYMENT_STATUSES = Object.freeze([ASAAS_PAYMENT_STATUSES.PENDING, ASAAS_PAYMENT_STATUSES.OVERDUE]);

// Forgets a charge that was deleted at Asaas while unpaid, so the payments list offers no link to it; paid rows stay.
async function handlePaymentDeleted(prisma, payment, logger) {
  if (!payment?.id) return;
  const { count } = await prisma.platformSubscriptionPayment.deleteMany({
    where: { asaasPaymentId: payment.id, status: { in: [...UNPAID_PAYMENT_STATUSES] } },
  });
  logger.info({ paymentId: payment.id, removed: count }, '[asaas-webhook] PAYMENT_DELETED — unpaid charge forgotten');
}

const BILLING_ONLY_HANDLERS = Object.freeze({
  [ASAAS_WEBHOOK_EVENTS.PAYMENT_CHARGEBACK_REQUESTED]: (prisma, event, logger, asaas) =>
    handleChargebackRequested(prisma, event.payment, logger, asaas),
  [ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_INACTIVATED]: (prisma, event, logger, asaas) =>
    handleSubscriptionInactivated(prisma, event.subscription, logger, asaas),
  [ASAAS_WEBHOOK_EVENTS.PAYMENT_DELETED]: (prisma, event, logger) => handlePaymentDeleted(prisma, event.payment, logger),
});

// Whether the event is one that is only handled with platform billing on.
function isBillingOnlyEvent(eventType) {
  return Object.hasOwn(BILLING_ONLY_HANDLERS, eventType ?? '');
}

// Trainer whose plan an event concerns: through the stored charge, the Asaas subscription or the upgrade reference; null when none is known.
async function findEventTrainerId(prisma, event) {
  const paymentRow = event.payment?.id
    ? await prisma.platformSubscriptionPayment.findUnique({
        where: { asaasPaymentId: event.payment.id },
        select: { subscription: { select: { trainerId: true } } },
      })
    : null;
  if (paymentRow?.subscription) return paymentRow.subscription.trainerId;
  const platformSubscription = await findSubscriptionByAsaasId(prisma, event.subscription?.id ?? event.payment?.subscription);
  if (platformSubscription) return platformSubscription.trainerId;
  return parseUpgradeReference(event.payment?.externalReference)?.trainerId ?? null;
}

// Whether platform billing is on for the trainer the event concerns (the trainer is only looked up in the admins mode).
function isEventBilled(prisma, event) {
  return isBillingEnabledForTrainerOf(prisma, () => findEventTrainerId(prisma, event));
}

// Handles chargeback, inactivation and charge deletion; with platform billing off for the trainer they stay unrecognized, as before.
async function handleBillingOnlyEvent(prisma, event, logger, asaas) {
  if (!(await isEventBilled(prisma, event))) {
    logger.warn({ eventType: event.event }, '[asaas-webhook] Unrecognized event type — ignoring');
    return false;
  }
  await BILLING_ONLY_HANDLERS[event.event](prisma, event, logger, asaas);
  return true;
}

// Reads the stored row of a charge, or null when the event names no charge or none was stored.
function findPaymentRow(prisma, payment) {
  if (!payment?.id) return null;
  return prisma.platformSubscriptionPayment.findUnique({ where: { asaasPaymentId: payment.id } });
}

// Takes away what a refunded or charged-back payment paid for: an upgrade goes back to the previous tier, a payment of the current period ends the plan.
async function revokeWhatPaymentPaidFor(prisma, payment, paymentRow, logger, asaas) {
  if (await undoRefundedUpgrade(prisma, payment, logger, asaas)) return;
  await revokeCurrentPeriod(prisma, payment, paymentRow, logger, asaas);
}

// PAYMENT_CHARGEBACK_REQUESTED: revokes what the payment paid for unless its row was already refunded.
async function handleChargebackRequested(prisma, payment, logger, asaas) {
  if (!payment?.id) return;
  const paymentRow = await findPaymentRow(prisma, payment);
  await revokeWhatPaymentPaidFor(prisma, payment, paymentRow, logger, asaas);
}

// PAYMENT_REFUNDED: marks the payment row; with platform billing on for the trainer it also revokes what the payment paid for, judged by the status stored before this event.
async function handleRefundEvent(prisma, event, logger, asaas) {
  const { payment } = event;
  if (!payment?.id || !(await isEventBilled(prisma, event))) {
    await handlePaymentRefunded(prisma, payment, logger);
    return;
  }
  const paymentRow = await findPaymentRow(prisma, payment);
  await handlePaymentRefunded(prisma, payment, logger);
  await revokeWhatPaymentPaidFor(prisma, payment, paymentRow, logger, asaas);
}

// Whether the tier of the row was never paid through its Asaas subscription: a trial or a checkout still open.
function isTierNotBilledYet(platformSubscription) {
  return platformSubscription.status === PLATFORM_SUBSCRIPTION_STATUSES.TRIALING || Boolean(platformSubscription.checkoutPendingSince);
}

// Moves a paid plan to FREE (founder-aware) only while the row is as it was read, then deletes its unpaid upgrade charge.
async function endPaidPlan(prisma, platformSubscription, asaas, logger) {
  const downgraded = await downgradeSubscriptionToFree(prisma, platformSubscription, {
    releaseAsaasLink: true,
    onlyIf: stillOnPaidSubscription(platformSubscription),
  });
  if (downgraded) await dropUnpaidUpgradeCharge(asaas, platformSubscription.pendingUpgradePaymentId, logger);
  return downgraded;
}

// Ends a paid plan whose Asaas subscription was inactivated: at once when the paid period is over, at its end otherwise.
async function endInactivatedPaidPlan(prisma, platformSubscription, logger, asaas) {
  const logContext = { asaasSubscriptionId: platformSubscription.asaasSubscriptionId, trainerId: platformSubscription.trainerId };
  const { currentPeriodEnd } = platformSubscription;
  if (currentPeriodEnd && currentPeriodEnd.getTime() > Date.now()) {
    await prisma.platformSubscription.updateMany({
      where: stillOnPaidSubscription(platformSubscription),
      data: { cancelAtPeriodEnd: true },
    });
    logger.info(logContext, '[asaas-webhook] SUBSCRIPTION_INACTIVATED — plan kept until the period ends');
    return;
  }
  const downgraded = await endPaidPlan(prisma, platformSubscription, asaas, logger);
  if (downgraded) await deleteAsaasSubscriptionQuietly(asaas, platformSubscription.asaasSubscriptionId, logger);
  logger.info({ ...logContext, downgraded }, '[asaas-webhook] SUBSCRIPTION_INACTIVATED — downgraded to FREE');
}

// SUBSCRIPTION_INACTIVATED: only a paid plan ends; a trial or an open checkout keeps its tier.
async function handleSubscriptionInactivated(prisma, subscription, logger, asaas) {
  const platformSubscription = await findSubscriptionByAsaasId(prisma, subscription?.id);
  if (!platformSubscription || !isPurchasableTier(platformSubscription.tier)) {
    logger.warn({ asaasSubscriptionId: subscription?.id }, '[asaas-webhook] SUBSCRIPTION_INACTIVATED — no paid plan to end');
    return;
  }
  if (isTierNotBilledYet(platformSubscription)) {
    logger.info({ asaasSubscriptionId: subscription.id }, '[asaas-webhook] SUBSCRIPTION_INACTIVATED — tier not billed yet, kept');
    return;
  }
  await endInactivatedPaidPlan(prisma, platformSubscription, logger, asaas);
}

// Whether the subscription is billed and already paid for a purchasable tier (the only state an upgrade charge applies to).
function isPaidPlan(platformSubscription) {
  return (
    Boolean(platformSubscription?.asaasSubscriptionId) &&
    !platformSubscription.checkoutPendingSince &&
    isPurchasableTier(platformSubscription.tier)
  );
}

// Invoice link of an Asaas payment as row data; empty when the payload has none, so a stored link is never erased.
function invoiceUrlData(payment) {
  return payment.invoiceUrl ? { invoiceUrl: payment.invoiceUrl } : {};
}

const NO_PAYMENT_TERMS = Object.freeze({ tier: null, billingCycle: null, isUpgrade: false });

// Tier, cycle and upgrade flag a charge pays for, read from its Asaas reference; none when the reference names no purchasable tier.
function paymentTermsData(platformSubscription, payment) {
  const upgrade = parseUpgradeReference(payment.externalReference);
  const tier = upgrade?.tier ?? parseTierFromExternalReference(payment.externalReference);
  if (!isPurchasableTier(tier)) return NO_PAYMENT_TERMS;
  return { tier, billingCycle: upgrade ? null : (platformSubscription.billingCycle ?? null), isUpgrade: Boolean(upgrade) };
}

// Stores a charge as CONFIRMED, creating its row when the PAYMENT_CREATED event never arrived.
function recordConfirmedPayment(prisma, platformSubscription, payment) {
  return prisma.platformSubscriptionPayment.upsert({
    where: { asaasPaymentId: payment.id },
    create: {
      subscriptionId: platformSubscription.id,
      asaasPaymentId: payment.id,
      amount: payment.value ?? 0,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      dueDate: parseDueDate(payment.dueDate),
      paidAt: new Date(),
      billingType: normalizeBillingType(payment.billingType),
      ...invoiceUrlData(payment),
      ...paymentTermsData(platformSubscription, payment),
    },
    update: {
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      paidAt: new Date(),
      ...invoiceUrlData(payment),
    },
  });
}

// Why a confirmed upgrade charge cannot flip the tier, or null when it can: it must be the stored charge of the pending change of a paid plan.
function upgradeRefusal(platformSubscription, payment, upgrade) {
  if (!isPaidPlan(platformSubscription)) return 'no paid plan to upgrade';
  if (upgrade.tier !== platformSubscription.pendingTier) return 'the change is no longer pending';
  if (payment.id !== platformSubscription.pendingUpgradePaymentId) return 'it is not the charge of the pending change';
  if (!isPurchasableTier(upgrade.tier) || !isTierUpgrade(platformSubscription.tier, upgrade.tier)) return 'the tier is not above the current one';
  return null;
}

// Price per cycle the row pays before an upgrade: the stored one, or the tier's price when none was stored.
function priceBeforeUpgrade(platformSubscription) {
  if (platformSubscription.priceAmount !== null && platformSubscription.priceAmount !== undefined) return platformSubscription.priceAmount;
  return getPlanPrice(platformSubscription.tier, platformSubscription.billingCycle, platformSubscription.founderPricing).amount;
}

// Row data that remembers a paid upgrade (the first of the period stores the starting tier and price, later ones add their charge); nothing with billing off (`billed`).
function upgradeToUndo(platformSubscription, payment, billed) {
  if (!billed) return {};
  if (platformSubscription.upgradedFromTier) return { upgradePaymentIds: { push: payment.id } };
  return {
    upgradedFromTier: platformSubscription.tier,
    upgradedFromPrice: priceBeforeUpgrade(platformSubscription),
    upgradePaymentIds: [payment.id],
  };
}

// Flips the tier to the paid one only while the row still holds the pending change and the charge that was read.
async function applyPaidUpgrade(prisma, platformSubscription, payment, upgrade) {
  const billed = await isBillingEnabledForTrainer(prisma, platformSubscription.trainerId);
  const { amount } = getPlanPrice(upgrade.tier, platformSubscription.billingCycle, platformSubscription.founderPricing);
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      ...stillOnPaidSubscription(platformSubscription),
      tier: platformSubscription.tier,
      pendingTier: upgrade.tier,
      pendingUpgradePaymentId: payment.id,
    },
    data: {
      tier: upgrade.tier,
      pendingTier: null,
      pendingUpgradePaymentId: null,
      priceAmount: amount,
      ...upgradeToUndo(platformSubscription, payment, billed),
    },
  });
  return count > 0;
}

// Applies a confirmed upgrade charge: the payment is always recorded; the tier flips and blocked students come back only for the stored charge.
async function handleUpgradePaymentConfirmed(prisma, payment, upgrade, logger) {
  const platformSubscription = await prisma.platformSubscription.findUnique({ where: { trainerId: upgrade.trainerId } });
  const sameCustomer = !payment.customer || payment.customer === platformSubscription?.asaasCustomerId;
  if (!platformSubscription || !sameCustomer) {
    logger.error(
      {
        event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT,
        paymentId: payment.id,
        asaasCustomerId: payment.customer ?? null,
        value: payment.value ?? null,
        trainerId: upgrade.trainerId,
      },
      '[asaas-webhook] upgrade charge confirmed without a plan of that customer to upgrade — nothing recorded, nothing granted; the charge needs a refund',
    );
    return;
  }

  await recordConfirmedPayment(prisma, platformSubscription, payment);
  const logContext = { paymentId: payment.id, trainerId: platformSubscription.trainerId, tier: upgrade.tier };
  const refusal = upgradeRefusal(platformSubscription, payment, upgrade);
  if (refusal || !(await applyPaidUpgrade(prisma, platformSubscription, payment, upgrade))) {
    logger.error(
      {
        ...logContext,
        event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT,
        pendingTier: platformSubscription.pendingTier,
        reason: refusal ?? 'the plan changed meanwhile',
      },
      '[asaas-webhook] upgrade charge confirmed but not applied — payment recorded, tier kept; the charge needs a refund',
    );
    return;
  }
  await reactivateStudentsUpToCap(prisma, platformSubscription.trainerId);
  logger.info(logContext, '[asaas-webhook] upgrade charge confirmed — tier upgraded');
}

// Whether a confirmed renewal carries the tier of a pending upgrade whose prorated charge was never paid (the renewal supersedes it).
function supersedesUnpaidUpgrade(platformSubscription, appliedTier, billed) {
  if (!billed || appliedTier === null || !platformSubscription.pendingUpgradePaymentId) return false;
  return appliedTier === platformSubscription.pendingTier;
}

// Writes the state a confirmed renewal leads to; with platform billing on (`billed`) only while the row still holds the Asaas subscription that was paid.
async function applyConfirmedRenewal(prisma, platformSubscription, payment, { data, billed }) {
  if (!billed) {
    await prisma.platformSubscription.update({ where: { id: platformSubscription.id }, data });
    return true;
  }
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: platformSubscription.id, asaasSubscriptionId: payment.subscription },
    data,
  });
  return count > 0;
}

// Whether a confirmed renewal still carries a tier below the paid one that no downgrade asked for (it was generated before an upgrade).
function isRenewalOfOutgrownTier(platformSubscription, resolvedTier, billed) {
  if (!billed || resolvedTier === null || !isPaidPlan(platformSubscription)) return false;
  return isTierUpgrade(resolvedTier, platformSubscription.tier) && resolvedTier !== platformSubscription.pendingTier;
}

// Period and price fields a confirmed charge sets with platform billing on: the period follows the billing cycle, and an upgrade of the period before can no longer be undone.
function billingFieldsOnConfirm(platformSubscription, payment, appliedTier, billed) {
  if (!billed) return {};
  const periodStart = payment.dueDate ? parseDueDate(payment.dueDate) : null;
  const carriesPrice = appliedTier !== null && payment.value !== undefined && payment.value !== null;
  return {
    ...(periodStart && {
      currentPeriodStart: periodStart,
      currentPeriodEnd: addBillingCycle(periodStart, platformSubscription.billingCycle),
    }),
    ...(carriesPrice && { priceAmount: payment.value }),
    ...(appliedTier !== null && appliedTier === platformSubscription.pendingTier && { pendingTier: null, pendingUpgradePaymentId: null }),
    ...NO_UPGRADE_TO_UNDO,
  };
}

// Whether a confirmed charge pays a period that has not started: the first charge of a BETA checkout, due on a later UTC day (platform billing on only).
function paysPeriodAfterBeta(platformSubscription, payment, appliedTier, billed) {
  if (!billed || appliedTier === null || !payment.dueDate) return false;
  if (platformSubscription.tier !== PLATFORM_PLAN_TIERS.BETA) return false;
  return utcDay(parseDueDate(payment.dueDate)) > utcDay(new Date());
}

// Tier fields a confirmed charge writes: the paid tier at once, or kept as pending on a BETA row until its paid period starts.
function tierFieldsOnConfirm(appliedTier, startsLater) {
  if (appliedTier === null) return {};
  return startsLater ? { pendingTier: appliedTier, pendingUpgradePaymentId: null, ...NO_UPGRADE_TO_UNDO } : { tier: appliedTier };
}

// What a confirmed charge does to a scheduled cancellation: with platform billing on it stays (the cancelled Asaas subscription bills no more, so the job ends the plan at the new period end).
function cancellationOnConfirm(billed) {
  return billed ? {} : { cancelAtPeriodEnd: false };
}

// Subscription state an overdue charge leads to, with platform billing on or off (`billed`); null leaves the row alone (an unpaid checkout is not a failed renewal).
function subscriptionDataOnOverdue(platformSubscription, billed) {
  const pastDue = {
    status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE,
    pastDueSince: platformSubscription.pastDueSince ?? new Date(),
  };
  if (!billed) return isPurchasableTier(platformSubscription.tier) ? pastDue : ASAAS_UNLINK_DATA;
  const isBeta = platformSubscription.tier === PLATFORM_PLAN_TIERS.BETA;
  return platformSubscription.checkoutPendingSince && !isBeta ? null : pastDue;
}

// Row of a charge whose PAYMENT_CREATED event never arrived, created as OVERDUE.
function overduePaymentRow(platformSubscription, payment) {
  return {
    subscriptionId: platformSubscription.id,
    asaasPaymentId: payment.id,
    amount: payment.value ?? 0,
    status: ASAAS_PAYMENT_STATUSES.OVERDUE,
    dueDate: parseDueDate(payment.dueDate),
    billingType: normalizeBillingType(payment.billingType),
    ...invoiceUrlData(payment),
    ...paymentTermsData(platformSubscription, payment),
  };
}

// Marks a charge OVERDUE only while it is unpaid, creating its row when missing; false when it was already paid or refunded.
async function markUnpaidPaymentOverdue(prisma, platformSubscription, payment) {
  const { count } = await prisma.platformSubscriptionPayment.updateMany({
    where: { asaasPaymentId: payment.id, status: { in: [...UNPAID_PAYMENT_STATUSES] } },
    data: { status: ASAAS_PAYMENT_STATUSES.OVERDUE, ...invoiceUrlData(payment) },
  });
  if (count > 0) return true;
  const paymentRow = await prisma.platformSubscriptionPayment.upsert({
    where: { asaasPaymentId: payment.id },
    create: overduePaymentRow(platformSubscription, payment),
    update: {},
  });
  return paymentRow.status === ASAAS_PAYMENT_STATUSES.OVERDUE;
}

// PAYMENT_OVERDUE with platform billing on: a charge already paid changes nothing, and the plan only goes PAST_DUE while it holds the Asaas subscription that was read.
async function handleBilledPaymentOverdue(prisma, platformSubscription, payment, logger) {
  if (!(await markUnpaidPaymentOverdue(prisma, platformSubscription, payment))) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_OVERDUE — payment already paid or refunded, ignoring');
    return;
  }
  const overdueData = subscriptionDataOnOverdue(platformSubscription, true);
  if (overdueData === null) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_OVERDUE — unpaid checkout, subscription left as is');
    return;
  }
  await prisma.platformSubscription.updateMany({
    where: { id: platformSubscription.id, asaasSubscriptionId: platformSubscription.asaasSubscriptionId },
    data: overdueData,
  });
  logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_OVERDUE — marked PAST_DUE');
}

// Reports a confirmed payment of an Asaas subscription no row holds: with platform billing on for the payer as an error entry that names them, since the money needs a refund.
async function reportPaymentWithoutSubscription(prisma, payment, logger) {
  const payer =
    isBillingSwitchedOn() && payment.customer
      ? await prisma.platformSubscription.findFirst({ where: { asaasCustomerId: payment.customer } })
      : null;
  if (!(await isBillingEnabledForTrainer(prisma, payer?.trainerId))) {
    logger.warn({ asaasSubscriptionId: payment.subscription }, '[asaas-webhook] PAYMENT_CONFIRMED — subscription not found in DB');
    return;
  }
  logger.error(
    {
      event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT,
      paymentId: payment.id,
      asaasSubscriptionId: payment.subscription ?? null,
      asaasCustomerId: payment.customer ?? null,
      value: payment.value ?? null,
      trainerId: payer?.trainerId ?? null,
    },
    '[asaas-webhook] PAYMENT_CONFIRMED — no plan holds this Asaas subscription; nothing recorded, nothing granted; the payment needs a refund',
  );
}

// Detaches a never-billed tier (FREE, BETA) from its deleted Asaas subscription; with platform billing on (`billed`) only while the row still holds it on the tier that was read, clearing what the checkout wrote.
async function unlinkDeletedSubscription(prisma, platformSubscription, billed) {
  if (!billed) {
    await prisma.platformSubscription.update({
      where: { id: platformSubscription.id },
      data: ASAAS_UNLINK_DATA,
    });
    return true;
  }
  const { count } = await prisma.platformSubscription.updateMany({
    where: { id: platformSubscription.id, asaasSubscriptionId: platformSubscription.asaasSubscriptionId, tier: platformSubscription.tier },
    data: { ...ASAAS_UNLINK_DATA, ...NO_BILLING_TERMS },
  });
  return count > 0;
}

async function handlePaymentCreated(prisma, payment, logger) {
  if (!payment?.id) return;

  const existing = await prisma.platformSubscriptionPayment.findUnique({
    where: { asaasPaymentId: payment.id },
  });
  if (existing) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_CREATED — already exists, skipping');
    return;
  }

  const platformSubscription = await findSubscriptionByAsaasId(prisma, payment.subscription);
  if (!platformSubscription) {
    logger.warn({ asaasSubscriptionId: payment.subscription }, '[asaas-webhook] PAYMENT_CREATED — subscription not found in DB');
    return;
  }

  await prisma.platformSubscriptionPayment.create({
    data: {
      subscriptionId: platformSubscription.id,
      asaasPaymentId: payment.id,
      amount: payment.value ?? 0,
      status: ASAAS_PAYMENT_STATUSES.PENDING,
      dueDate: parseDueDate(payment.dueDate),
      billingType: normalizeBillingType(payment.billingType),
      ...invoiceUrlData(payment),
      ...paymentTermsData(platformSubscription, payment),
    },
  });

  logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_CREATED — upserted as PENDING');
}

async function handlePaymentConfirmed(prisma, payment, logger, asaas = null) {
  if (!payment?.id) return;

  const existingPayment = await prisma.platformSubscriptionPayment.findUnique({
    where: { asaasPaymentId: payment.id },
  });

  // Idempotency: skip if already confirmed
  if (existingPayment?.status === ASAAS_PAYMENT_STATUSES.CONFIRMED) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_CONFIRMED — already confirmed, skipping');
    return;
  }

  if (isBetaReference(payment.externalReference)) {
    logger.warn({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_CONFIRMED — BETA reference is never billed; ignoring');
    return;
  }

  const upgrade = parseUpgradeReference(payment.externalReference);
  if (upgrade) {
    await handleUpgradePaymentConfirmed(prisma, payment, upgrade, logger);
    return;
  }

  const platformSubscription = await findSubscriptionByAsaasId(prisma, payment.subscription);
  if (!platformSubscription) {
    await reportPaymentWithoutSubscription(prisma, payment, logger);
    return;
  }

  await recordConfirmedPayment(prisma, platformSubscription, payment);
  const billed = await isBillingEnabledForTrainer(prisma, platformSubscription.trainerId);

  // Resolve the tier from the subscription's externalReference
  const resolvedTier = resolveTierFromPayment(payment, platformSubscription);

  if (resolvedTier === null) {
    logger.warn(
      {
        paymentId: payment.id,
        trainerId: platformSubscription.trainerId,
        externalReference: payment.externalReference ?? null,
      },
      '[asaas-webhook] PAYMENT_CONFIRMED — externalReference missing or unparseable; tier left unchanged',
    );
  }

  // Compute new period end: 1 month from due date
  const currentPeriodEnd = payment.dueDate
    ? addOneMonth(new Date(payment.dueDate))
    : null;

  // why: a renewal generated before a paid upgrade still says the old tier and price; it renews the period and nothing else.
  const appliedTier = isRenewalOfOutgrownTier(platformSubscription, resolvedTier, billed) ? null : resolvedTier;

  // why: a BETA trainer who pays the scheduled first charge early keeps the beta limits until the period that charge pays for starts; the billing job flips the tier then.
  const startsLater = paysPeriodAfterBeta(platformSubscription, payment, appliedTier, billed);

  const applied = await applyConfirmedRenewal(prisma, platformSubscription, payment, {
    billed,
    data: {
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      pastDueSince: null,
      checkoutPendingSince: null,
      currentPeriodEnd,
      ...cancellationOnConfirm(billed),
      ...billingFieldsOnConfirm(platformSubscription, payment, appliedTier, billed),
      ...tierFieldsOnConfirm(appliedTier, startsLater),
    },
  });
  if (!applied) {
    logger.error(
      {
        event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT,
        paymentId: payment.id,
        trainerId: platformSubscription.trainerId,
        asaasSubscriptionId: payment.subscription,
      },
      '[asaas-webhook] PAYMENT_CONFIRMED — the plan no longer holds this Asaas subscription; payment recorded, nothing granted; it needs a refund',
    );
    return;
  }

  if (startsLater) {
    logger.info(
      { paymentId: payment.id, trainerId: platformSubscription.trainerId, pendingTier: appliedTier },
      '[asaas-webhook] PAYMENT_CONFIRMED — paid before the period starts; BETA kept until then',
    );
    return;
  }

  await syncStudentsAfterTierChange(prisma, platformSubscription, appliedTier);
  if (supersedesUnpaidUpgrade(platformSubscription, appliedTier, billed)) {
    await dropUnpaidUpgradeCharge(asaas, platformSubscription.pendingUpgradePaymentId, logger);
  }

  logger.info(
    { paymentId: payment.id, tier: resolvedTier ?? platformSubscription.tier },
    '[asaas-webhook] PAYMENT_CONFIRMED — subscription activated',
  );
}

async function handlePaymentOverdue(prisma, payment, logger) {
  if (!payment?.id) return;

  const platformSubscription = await findSubscriptionByAsaasId(prisma, payment.subscription);
  if (!platformSubscription) {
    logger.warn({ asaasSubscriptionId: payment.subscription }, '[asaas-webhook] PAYMENT_OVERDUE — subscription not found in DB');
    return;
  }

  if (await isBillingEnabledForTrainer(prisma, platformSubscription.trainerId)) {
    await handleBilledPaymentOverdue(prisma, platformSubscription, payment, logger);
    return;
  }

  await prisma.platformSubscriptionPayment.upsert({
    where: { asaasPaymentId: payment.id },
    create: overduePaymentRow(platformSubscription, payment),
    update: {
      status: ASAAS_PAYMENT_STATUSES.OVERDUE,
      ...invoiceUrlData(payment),
    },
  });

  const overdueData = subscriptionDataOnOverdue(platformSubscription, false);
  if (overdueData === null) {
    logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_OVERDUE — unpaid checkout, subscription left as is');
    return;
  }

  await prisma.platformSubscription.update({ where: { id: platformSubscription.id }, data: overdueData });

  logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_OVERDUE — marked PAST_DUE');
}

async function handlePaymentRefunded(prisma, payment, logger) {
  if (!payment?.id) return;

  await prisma.platformSubscriptionPayment.updateMany({
    where: { asaasPaymentId: payment.id },
    data: { status: ASAAS_PAYMENT_STATUSES.REFUNDED },
  });

  logger.info({ paymentId: payment.id }, '[asaas-webhook] PAYMENT_REFUNDED — marked as refunded');
}

// SUBSCRIPTION_DELETED with platform billing on: only a paid plan ends, through the founder-aware downgrade to FREE.
async function endDeletedBilledSubscription(prisma, platformSubscription, logger, asaas) {
  const logContext = { asaasSubscriptionId: platformSubscription.asaasSubscriptionId, trainerId: platformSubscription.trainerId };
  if (isTierNotBilledYet(platformSubscription)) {
    logger.info(logContext, '[asaas-webhook] SUBSCRIPTION_DELETED — unpaid checkout, tier kept');
    return;
  }
  const downgraded = await endPaidPlan(prisma, platformSubscription, asaas, logger);
  logger.info({ ...logContext, downgraded }, '[asaas-webhook] SUBSCRIPTION_DELETED — paid plan ended, downgraded to FREE');
}

async function handleSubscriptionDeleted(prisma, subscription, logger, asaas = null) {
  if (!subscription?.id) return;

  const platformSubscription = await findSubscriptionByAsaasId(prisma, subscription.id);
  if (!platformSubscription) {
    logger.warn({ asaasSubscriptionId: subscription.id }, '[asaas-webhook] SUBSCRIPTION_DELETED — not found in DB');
    return;
  }

  const billed = await isBillingEnabledForTrainer(prisma, platformSubscription.trainerId);
  if (!isPurchasableTier(platformSubscription.tier)) {
    const unlinked = await unlinkDeletedSubscription(prisma, platformSubscription, billed);
    logger.info(
      { asaasSubscriptionId: subscription.id, trainerId: platformSubscription.trainerId },
      unlinked
        ? '[asaas-webhook] SUBSCRIPTION_DELETED — non-purchasable tier kept, Asaas link dropped'
        : '[asaas-webhook] SUBSCRIPTION_DELETED — the plan changed meanwhile, row left as is',
    );
    return;
  }

  if (billed) {
    await endDeletedBilledSubscription(prisma, platformSubscription, logger, asaas);
    return;
  }

  await prisma.platformSubscription.update({
    where: { id: platformSubscription.id },
    data: {
      tier: FREE_TIER,
      status: PLATFORM_SUBSCRIPTION_STATUSES.CANCELED,
      asaasSubscriptionId: null,
      checkoutPendingSince: null,
    },
  });

  await enforceStudentCapAfterDowngrade(prisma, platformSubscription.trainerId);

  logger.info(
    { asaasSubscriptionId: subscription.id, trainerId: platformSubscription.trainerId },
    '[asaas-webhook] SUBSCRIPTION_DELETED — downgraded to FREE, soft-block enforced',
  );
}

// ─── Internal helpers ──────────────────────────────────────────────────────────

// Unblocks students on an upgrade and re-applies the student cap on any other tier change.
async function syncStudentsAfterTierChange(prisma, platformSubscription, resolvedTier) {
  if (resolvedTier === null || resolvedTier === platformSubscription.tier) return;
  if (isTierUpgrade(platformSubscription.tier, resolvedTier)) {
    await reactivateStudentsUpToCap(prisma, platformSubscription.trainerId);
    return;
  }
  await enforceStudentCapAfterDowngrade(prisma, platformSubscription.trainerId);
}

const VALID_BILLING_TYPES = new Set(['PIX', 'CREDIT_CARD', 'BOLETO']);

function normalizeBillingType(rawBillingType) {
  if (VALID_BILLING_TYPES.has(rawBillingType)) return rawBillingType;
  // UNDEFINED or anything else → default to PIX (least assumption)
  return 'PIX';
}

// Whether the payment reference targets the invite-only BETA tier.
function isBetaReference(externalReference) {
  return parseTierFromExternalReference(externalReference) === PLATFORM_PLAN_TIERS.BETA;
}

/**
 * Parses the intended tier from the payment's externalReference.
 * Returns the tier string on success, or null if externalReference is
 * missing, unparseable, or resolves to FREE (which should never be billed).
 * Callers must NOT flip the subscription tier when null is returned.
 */
function resolveTierFromPayment(payment, platformSubscription) {
  const refTier = parseTierFromExternalReference(payment.externalReference);
  if (PURCHASABLE_TIERS.includes(refTier)) {
    return refTier;
  }
  // externalReference is missing or unparseable — fall back to the existing
  // DB tier only when it is already a paid tier (safe: we know from previous
  // payment/checkout what tier was set). If the current tier is FREE we cannot
  // verify what was purchased, so return null to block any upgrade.
  if (PURCHASABLE_TIERS.includes(platformSubscription.tier)) {
    return platformSubscription.tier;
  }
  return null;
}

function addOneMonth(date) {
  const result = new Date(date);
  result.setMonth(result.getMonth() + 1);
  return result;
}
