import * as asaasClient from '../billing/asaas-client.js';
import {
  ABANDONED_CHECKOUT_HOURS,
  ASAAS_BILLING_TYPES,
  ASAAS_PAYMENT_STATUSES,
  BETA_NOTICE_DAYS,
  BOLETO_ABANDONED_DAYS_AFTER_DUE,
  NO_UPGRADE_TO_UNDO,
  PAST_DUE_GRACE_DAYS,
  PIX_CHARGE_AVAILABLE_DAYS_BEFORE_DUE,
  PIX_DUE_SOON_DAYS_BEFORE_DUE,
  PLATFORM_BILLING_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PURCHASABLE_TIERS,
  TRIAL_NOTICE_DAYS,
} from '../constants/platform-plan.js';
import { addDays, billedSubscriptionsWhere, getBillingSettings, isBillingSwitchedOn } from '../helpers/platform-billing.js';
import { formatDateOnly, todayInBusinessTz } from '../helpers/date-helpers.js';
import { downgradeSubscriptionToFree, enforceStudentCapAfterDowngrade } from './platform-plan-service.js';
import { deleteAsaasSubscription, dropUnpaidUpgradeCharge, releasePendingCheckout } from './platform-checkout-service.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const UNIQUE_VIOLATION_CODE = 'P2002';
const JOB_LOCK_KEY = 'platform-billing-job';
const JOB_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const JOB_LOCK_MAX_WAIT_MS = 10 * 1000;
// The run stops starting new work this long before the lock's transaction times out, so the lock outlives the work in flight.
const JOB_LOCK_SAFETY_MARGIN_MS = 2 * 60 * 1000;
const JOB_RUN_BUDGET_MS = JOB_LOCK_TIMEOUT_MS - JOB_LOCK_SAFETY_MARGIN_MS;
const ASAAS_NOT_FOUND_STATUS = 404;
const WITH_RECIPIENT = Object.freeze({
  trainer: { select: { user: { select: { email: true, firstName: true, deletedAt: true } } } },
});

// Whole days left until the given instant, rounded up (2.1 days left counts as 3).
function daysLeftUntil(instant, now) {
  return Math.ceil((instant.getTime() - now.getTime()) / MS_PER_DAY);
}

// Records that an email was sent; answers false when the same trainer, event and reference were already recorded.
async function claimNotification(prisma, notification) {
  try {
    await prisma.platformBillingNotification.create({ data: notification });
    return true;
  } catch (error) {
    if (error?.code === UNIQUE_VIOLATION_CODE) return false;
    throw error;
  }
}

// Sends one billing email at most once per trainer, event and reference; a failed send frees the claim for the next run.
async function notifyOnce(prisma, context, subscription, { event, reference, send }) {
  const user = subscription.trainer?.user;
  if (!user?.email || user.deletedAt) return false;
  const notification = { trainerId: subscription.trainerId, event, reference };
  if (!(await claimNotification(prisma, notification))) return false;
  try {
    await send({ to: user.email, firstName: user.firstName });
    return true;
  } catch (err) {
    context.logger.error({ err, trainerId: subscription.trainerId, event }, '[platform-billing] email failed; it will be retried');
    await prisma.platformBillingNotification.deleteMany({ where: notification });
    return false;
  }
}

// Whether the run used up its time budget; from then on nothing new starts and the next tick picks up what is left.
function isOutOfTime(context) {
  return Date.now() >= context.stopStartingWorkAt;
}

// Runs a step for every subscription; a failing one is logged and never stops the others. Returns how many succeeded.
async function forEachSubscription(context, subscriptions, stepName, work) {
  let done = 0;
  for (const subscription of subscriptions) {
    if (isOutOfTime(context)) {
      context.logger.warn({ step: stepName, handled: done, total: subscriptions.length }, '[platform-billing] time budget used up; the rest waits for the next run');
      break;
    }
    try {
      await work(subscription);
      done += 1;
    } catch (err) {
      context.logger.error({ err, trainerId: subscription.trainerId }, `[platform-billing] ${stepName} failed for a subscription`);
    }
  }
  return done;
}

// Deletes at Asaas the subscription of a row that was already moved to FREE; a failure is logged with the id, since no later run retries it.
async function deleteReleasedSubscription(context, subscription) {
  try {
    await deleteAsaasSubscription(context.asaasConfig, context.httpClient, subscription.asaasSubscriptionId);
  } catch (err) {
    context.logger.error(
      { err, trainerId: subscription.trainerId, asaasSubscriptionId: subscription.asaasSubscriptionId },
      '[platform-billing] plan downgraded but its Asaas subscription could not be deleted; delete it at Asaas by hand',
    );
  }
}

// Deletes at Asaas the unpaid upgrade charge of a row the job moved to FREE; a failure is logged with the payment id.
function dropUpgradeChargeOf(context, subscription) {
  const asaas = { config: context.asaasConfig, httpClient: context.httpClient };
  return dropUnpaidUpgradeCharge(asaas, subscription.pendingUpgradePaymentId, context.logger);
}

// Moves a subscription to FREE only while it still is as the job read it; then deletes its unpaid upgrade charge and released Asaas subscription and emails the trainer once.
async function downgradeAndNotify(prisma, context, subscription, { reference, releaseAsaasLink, onlyIf }) {
  const downgraded = await downgradeSubscriptionToFree(prisma, subscription, { now: context.now, releaseAsaasLink, onlyIf });
  if (!downgraded) {
    context.logger.info({ trainerId: subscription.trainerId }, '[platform-billing] subscription changed after it was read; downgrade skipped');
    return;
  }
  await dropUpgradeChargeOf(context, subscription);
  if (releaseAsaasLink && subscription.asaasSubscriptionId) await deleteReleasedSubscription(context, subscription);
  await notifyOnce(prisma, context, subscription, {
    event: PLATFORM_BILLING_EVENTS.PLAN_DOWNGRADED,
    reference,
    send: (recipient) => context.emailHandler.sendPlatformPlanDowngradedEmail(recipient),
  });
}

// Reads the charges Asaas generated for a checkout; a subscription Asaas no longer knows has none.
async function listChargesAtAsaas(context, asaasSubscriptionId) {
  try {
    const listing = await asaasClient.listSubscriptionPayments(context.httpClient, context.asaasConfig, asaasSubscriptionId);
    return listing?.data ?? [];
  } catch (error) {
    if (error?.details?.asaasStatus === ASAAS_NOT_FOUND_STATUS) return [];
    throw error;
  }
}

// First charge of an open checkout: the stored payment row or, when its PAYMENT_CREATED event was missed, the Asaas listing; null when neither has one.
async function findCheckoutCharge(prisma, context, subscription) {
  const stored = await prisma.platformSubscriptionPayment.findFirst({
    where: { subscriptionId: subscription.id, createdAt: { gte: subscription.checkoutPendingSince } },
    orderBy: { createdAt: 'asc' },
  });
  if (stored) return stored;
  const [firstCharge] = await listChargesAtAsaas(context, subscription.asaasSubscriptionId);
  return firstCharge ?? null;
}

// Whether a checkout already past the allowed hours can be dropped: a boleto waits until its due date plus the clearing days.
function isCheckoutAbandoned(charge, now) {
  if (charge?.billingType !== ASAAS_BILLING_TYPES.BOLETO || !charge.dueDate) return true;
  return now.getTime() > addDays(new Date(charge.dueDate), BOLETO_ABANDONED_DAYS_AFTER_DUE).getTime();
}

// Deletes at Asaas the checkouts nobody paid in time (hours for Pix and card, due date plus clearing days for boleto); a BETA row with a scheduled first charge is never one.
async function releaseAbandonedCheckouts(prisma, context) {
  const cutoff = new Date(context.now.getTime() - ABANDONED_CHECKOUT_HOURS * MS_PER_HOUR);
  const overdueCheckouts = await prisma.platformSubscription.findMany({
    where: {
      asaasSubscriptionId: { not: null },
      checkoutPendingSince: { lt: cutoff },
      tier: { not: PLATFORM_PLAN_TIERS.BETA },
      ...context.billedOnly,
    },
  });
  let released = 0;
  await forEachSubscription(context, overdueCheckouts, 'abandoned checkout', async (subscription) => {
    const charge = await findCheckoutCharge(prisma, context, subscription);
    if (!isCheckoutAbandoned(charge, context.now)) return;
    if (await releasePendingCheckout(prisma, context.asaasConfig, context.httpClient, subscription)) released += 1;
  });
  return released;
}

// Ends the trials that ran out without a confirmed payment.
async function endExpiredTrials(prisma, context) {
  const expired = await prisma.platformSubscription.findMany({
    where: { status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: { lte: context.now }, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, expired, 'trial end', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `trial:${subscription.trialEndsAt.toISOString()}`,
      releaseAsaasLink: false,
      onlyIf: { status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: subscription.trialEndsAt },
    }),
  );
}

// Ends the beta, once BETA_END_DATE has passed, for the BETA trainers with no first charge scheduled.
async function endBeta(prisma, context) {
  const { betaEndsAt } = context.settings;
  if (!betaEndsAt || context.now.getTime() < betaEndsAt.getTime()) return 0;
  const betaTrainers = await prisma.platformSubscription.findMany({
    where: { tier: PLATFORM_PLAN_TIERS.BETA, asaasSubscriptionId: null, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, betaTrainers, 'beta end', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `beta:${betaEndsAt.toISOString()}`,
      releaseAsaasLink: false,
      onlyIf: { tier: PLATFORM_PLAN_TIERS.BETA, asaasSubscriptionId: null },
    }),
  );
}

// State of a BETA row that paid its first charge early: linked to Asaas, checkout closed, the bought tier waiting as pending.
const BETA_WITH_PAID_PLAN_WAITING = Object.freeze({
  tier: PLATFORM_PLAN_TIERS.BETA,
  asaasSubscriptionId: { not: null },
  checkoutPendingSince: null,
  pendingTier: { in: [...PURCHASABLE_TIERS] },
});

// Moves one BETA row to the tier it paid for, only while it still is as the job read it, then applies the student cap of that tier; answers whether it did.
async function startPaidBetaPlan(prisma, context, subscription) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: {
      id: subscription.id,
      tier: PLATFORM_PLAN_TIERS.BETA,
      asaasSubscriptionId: subscription.asaasSubscriptionId,
      checkoutPendingSince: null,
      pendingTier: subscription.pendingTier,
    },
    data: { tier: subscription.pendingTier, pendingTier: null, pendingUpgradePaymentId: null, ...NO_UPGRADE_TO_UNDO },
  });
  if (count === 0) {
    context.logger.info({ trainerId: subscription.trainerId }, '[platform-billing] subscription changed after it was read; paid plan not started');
    return false;
  }
  await enforceStudentCapAfterDowngrade(prisma, subscription.trainerId);
  return true;
}

// Starts the plans BETA trainers paid for before their first due date, once the paid period has begun; returns how many started.
async function startPaidBetaPlans(prisma, context) {
  const waiting = await prisma.platformSubscription.findMany({
    where: { ...BETA_WITH_PAID_PLAN_WAITING, currentPeriodStart: { lte: context.now }, ...context.billedOnly },
  });
  let started = 0;
  await forEachSubscription(context, waiting, 'paid beta plan start', async (subscription) => {
    if (await startPaidBetaPlan(prisma, context, subscription)) started += 1;
  });
  return started;
}

// Ends the cancelled subscriptions whose paid period is over.
async function endCancelledPeriods(prisma, context) {
  const ended = await prisma.platformSubscription.findMany({
    where: {
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { lte: context.now },
      tier: { not: PLATFORM_PLAN_TIERS.FREE },
      ...context.billedOnly,
    },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, ended, 'cancel at period end', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `period:${subscription.currentPeriodEnd.toISOString()}`,
      releaseAsaasLink: true,
      onlyIf: {
        cancelAtPeriodEnd: true,
        currentPeriodEnd: subscription.currentPeriodEnd,
        tier: subscription.tier,
        asaasSubscriptionId: subscription.asaasSubscriptionId,
      },
    }),
  );
}

// Downgrades the subscriptions that stayed past due for the whole grace period.
async function endPastDueGrace(prisma, context) {
  const graceCutoff = addDays(context.now, -PAST_DUE_GRACE_DAYS);
  const overdue = await prisma.platformSubscription.findMany({
    where: { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: { lte: graceCutoff }, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, overdue, 'past-due downgrade', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `past-due:${subscription.pastDueSince.toISOString()}`,
      releaseAsaasLink: true,
      onlyIf: {
        status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE,
        pastDueSince: subscription.pastDueSince,
        asaasSubscriptionId: subscription.asaasSubscriptionId,
      },
    }),
  );
}

// State of a paid tier nobody is billed for: no Asaas link, no checkout open, yet billing terms that only a checkout writes.
const UNBILLED_PAID_TIER = Object.freeze({
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
});

// Moves to FREE one paid tier left without billing, only while it still is as the job read it; no email is sent.
async function endUnbilledPaidTier(prisma, context, subscription) {
  const downgraded = await downgradeSubscriptionToFree(prisma, subscription, {
    now: context.now,
    releaseAsaasLink: true,
    onlyIf: { ...UNBILLED_PAID_TIER, tier: subscription.tier },
  });
  if (!downgraded) return;
  await dropUpgradeChargeOf(context, subscription);
  context.logger.warn(
    { subscriptionId: subscription.id, trainerId: subscription.trainerId, tier: subscription.tier },
    '[platform-billing] paid tier without an Asaas subscription moved to FREE',
  );
}

// Sweeps the paid tiers left without billing (a payment confirmed after a downgrade, a lost link); admin grants carry no cycle or price and stay.
async function endUnbilledPaidTiers(prisma, context) {
  const unbilled = await prisma.platformSubscription.findMany({
    where: {
      ...UNBILLED_PAID_TIER,
      tier: { in: [...PURCHASABLE_TIERS] },
      OR: [{ billingCycle: { not: null } }, { priceAmount: { not: null } }],
      ...context.billedOnly,
    },
  });
  return forEachSubscription(context, unbilled, 'unbilled paid tier', (subscription) => endUnbilledPaidTier(prisma, context, subscription));
}

// Emails the trainers whose trial ends in one of the notice days.
async function sendTrialEndingNotices(prisma, context) {
  const trialing = await prisma.platformSubscription.findMany({
    where: { status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: { gt: context.now }, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  const due = trialing.filter((subscription) => TRIAL_NOTICE_DAYS.includes(daysLeftUntil(subscription.trialEndsAt, context.now)));
  return forEachSubscription(context, due, 'trial-ending email', (subscription) => {
    const daysLeft = daysLeftUntil(subscription.trialEndsAt, context.now);
    return notifyOnce(prisma, context, subscription, {
      event: PLATFORM_BILLING_EVENTS.TRIAL_ENDING,
      reference: `${subscription.trialEndsAt.toISOString()}:${daysLeft}`,
      send: (recipient) => context.emailHandler.sendPlatformTrialEndingEmail({ ...recipient, daysLeft }),
    });
  });
}

// Emails the BETA trainers without a scheduled charge when the beta ends in one of the notice days.
async function sendBetaEndingNotices(prisma, context) {
  const { betaEndsAt } = context.settings;
  if (!betaEndsAt || context.now.getTime() >= betaEndsAt.getTime()) return 0;
  const daysLeft = daysLeftUntil(betaEndsAt, context.now);
  if (!BETA_NOTICE_DAYS.includes(daysLeft)) return 0;
  const betaTrainers = await prisma.platformSubscription.findMany({
    where: { tier: PLATFORM_PLAN_TIERS.BETA, asaasSubscriptionId: null, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, betaTrainers, 'beta-ending email', (subscription) =>
    notifyOnce(prisma, context, subscription, {
      event: PLATFORM_BILLING_EVENTS.BETA_ENDING,
      reference: `${betaEndsAt.toISOString()}:${daysLeft}`,
      send: (recipient) => context.emailHandler.sendPlatformBetaEndingEmail({ ...recipient, daysLeft }),
    }),
  );
}

// Emails, once per overdue episode, the trainers whose plan is past due and still inside the grace period.
async function sendPaymentFailedNotices(prisma, context) {
  const pastDue = await prisma.platformSubscription.findMany({
    where: { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: { not: null }, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, pastDue, 'payment-failed email', (subscription) =>
    notifyOnce(prisma, context, subscription, {
      event: PLATFORM_BILLING_EVENTS.PAYMENT_FAILED,
      reference: subscription.pastDueSince.toISOString(),
      send: (recipient) => context.emailHandler.sendPlatformPaymentFailedEmail(recipient),
    }),
  );
}

// Plan of a Pix charge that gets reminders: still billed, not cancelled and with no checkout open.
const REMINDED_PLAN = Object.freeze({ asaasSubscriptionId: { not: null }, cancelAtPeriodEnd: false, checkoutPendingSince: null });

// Where clause of the deferred first charge of a BETA checkout still open: due on or after the São Paulo day the beta ends; none without a beta end.
function deferredBetaFirstCharge(betaEndsAt) {
  if (!betaEndsAt) return [];
  return [
    {
      dueDate: { gte: todayInBusinessTz(betaEndsAt) },
      subscription: { ...REMINDED_PLAN, tier: PLATFORM_PLAN_TIERS.BETA, checkoutPendingSince: { not: null } },
    },
  ];
}

// Where clause that keeps the charges of the subscriptions the job bills: all of them, or only those of admin trainers in the admins mode.
function billedChargesWhere(billedOnly) {
  return Object.keys(billedOnly).length === 0 ? {} : { subscription: billedOnly };
}

// Unpaid Pix charges, upgrade charges aside, due from the São Paulo day `today` to `lastDueDay`, of a reminded plan or the deferred first charge of a BETA checkout.
function findUnpaidPixCharges(prisma, { today, lastDueDay, betaEndsAt, billedOnly }) {
  return prisma.platformSubscriptionPayment.findMany({
    where: {
      status: ASAAS_PAYMENT_STATUSES.PENDING,
      billingType: ASAAS_BILLING_TYPES.PIX,
      isUpgrade: false,
      asaasPaymentId: { not: null },
      dueDate: { gte: today, lte: lastDueDay },
      OR: [{ subscription: REMINDED_PLAN }, ...deferredBetaFirstCharge(betaEndsAt)],
      ...billedChargesWhere(billedOnly),
    },
    include: { subscription: { include: WITH_RECIPIENT } },
  });
}

// Whether the charge is due on a later São Paulo day than the one it was created on (the first charge of a checkout is paid at once and gets no announcement).
function isDueAfterCreationDay(charge) {
  return charge.dueDate.getTime() > todayInBusinessTz(charge.createdAt).getTime();
}

// First São Paulo day of the due-soon window of a charge (the day before its due day).
function dueSoonWindowStart(charge) {
  return addDays(charge.dueDate, -PIX_DUE_SOON_DAYS_BEFORE_DUE);
}

// Whether the charge was created on a São Paulo day already inside its due-soon window.
function isCreatedInDueSoonWindow(charge) {
  return todayInBusinessTz(charge.createdAt).getTime() >= dueSoonWindowStart(charge).getTime();
}

// Whether the charge-available email is the only reminder of the charge: created inside its due-soon window and due after its creation day.
function isAnnouncedOnlyOnCreation(charge) {
  return isDueAfterCreationDay(charge) && isCreatedInDueSoonWindow(charge);
}

// Whether the charge gets its charge-available email on the São Paulo day `today`: never once its due-soon window opened, unless it was created inside it.
function isChargeAvailableEmailDue(charge, today) {
  if (!isDueAfterCreationDay(charge)) return false;
  return today.getTime() < dueSoonWindowStart(charge).getTime() || isCreatedInDueSoonWindow(charge);
}

// Emails the trainer, once per charge and event, the amount, due day and invoice link of a Pix charge.
function notifyPixCharge(prisma, context, charge, { event, send }) {
  return notifyOnce(prisma, context, charge.subscription, {
    event,
    reference: `${event}:${charge.asaasPaymentId}`,
    send: (recipient) =>
      send({
        ...recipient,
        name: recipient.firstName,
        amount: Number(charge.amount),
        dueDate: formatDateOnly(charge.dueDate),
        invoiceUrl: charge.invoiceUrl ?? null,
      }),
  });
}

// Announces the Pix charges due within the next days, each once, unless due the São Paulo day they were created on or first seen once the due-soon reminder took over.
async function sendPixChargeAvailableNotices(prisma, context) {
  const today = todayInBusinessTz(context.now);
  const lastDueDay = addDays(today, PIX_CHARGE_AVAILABLE_DAYS_BEFORE_DUE);
  const charges = await findUnpaidPixCharges(prisma, { today, lastDueDay, betaEndsAt: context.settings.betaEndsAt, billedOnly: context.billedOnly });
  const announced = charges.filter((charge) => isChargeAvailableEmailDue(charge, today));
  return forEachSubscription(context, announced, 'Pix charge-available email', (charge) =>
    notifyPixCharge(prisma, context, charge, {
      event: PLATFORM_BILLING_EVENTS.PIX_CHARGE_AVAILABLE,
      send: (args) => context.emailHandler.sendPlatformPixChargeAvailableEmail(args),
    }),
  );
}

// Reminds, once per charge, the trainers whose Pix charge is due the next São Paulo day or today, unless the charge-available email is its only reminder.
async function sendPixDueSoonNotices(prisma, context) {
  const today = todayInBusinessTz(context.now);
  const lastDueDay = addDays(today, PIX_DUE_SOON_DAYS_BEFORE_DUE);
  const charges = await findUnpaidPixCharges(prisma, { today, lastDueDay, betaEndsAt: context.settings.betaEndsAt, billedOnly: context.billedOnly });
  const reminded = charges.filter((charge) => !isAnnouncedOnlyOnCreation(charge));
  return forEachSubscription(context, reminded, 'Pix due-soon email', (charge) =>
    notifyPixCharge(prisma, context, charge, {
      event: PLATFORM_BILLING_EVENTS.PIX_CHARGE_DUE_SOON,
      send: (args) => context.emailHandler.sendPlatformPixChargeDueSoonEmail(args),
    }),
  );
}

const JOB_STEPS = Object.freeze([
  ['abandonedCheckouts', releaseAbandonedCheckouts],
  ['trialsEnded', endExpiredTrials],
  ['betaPlansStarted', startPaidBetaPlans],
  ['betaEnded', endBeta],
  ['periodsEnded', endCancelledPeriods],
  ['pastDueDowngraded', endPastDueGrace],
  ['unbilledTiersEnded', endUnbilledPaidTiers],
  ['trialEndingNotices', sendTrialEndingNotices],
  ['betaEndingNotices', sendBetaEndingNotices],
  ['paymentFailedNotices', sendPaymentFailedNotices],
  ['pixChargeAvailableNotices', sendPixChargeAvailableNotices],
  ['pixDueSoonNotices', sendPixDueSoonNotices],
]);

// Runs every step in order; a failing step is logged and never stops the next ones. Returns the count handled by each.
async function runJobSteps(prisma, context) {
  const summary = {};
  for (const [name, step] of JOB_STEPS) {
    try {
      summary[name] = await step(prisma, context);
    } catch (err) {
      context.logger.error({ err, step: name }, '[platform-billing] step failed');
      summary[name] = null;
    }
  }
  return summary;
}

/**
 * Runs the platform billing job: starts the plans paid during the beta, ends trials, the beta, cancelled periods, past-due graces and paid tiers left without billing, deletes abandoned checkouts and sends the billing emails.
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ now?: Date, asaasConfig: object, httpClient: Function, emailHandler: object, logger: object }} dependencies
 * @returns {Promise<object|null>} how many subscriptions each step handled; null when billing is off or another instance holds the lock.
 *   In the admins mode every step only reads the subscriptions of admin trainers (`context.billedOnly`).
 */
export async function runPlatformBillingJob(prisma, { now = new Date(), asaasConfig, httpClient, emailHandler, logger }) {
  if (!isBillingSwitchedOn()) return null;
  const context = {
    now,
    settings: getBillingSettings(),
    billedOnly: billedSubscriptionsWhere(),
    asaasConfig,
    httpClient,
    emailHandler,
    logger,
    stopStartingWorkAt: Date.now() + JOB_RUN_BUDGET_MS,
  };

  // why: the transaction only pins the connection that holds the advisory lock; the steps write through the pool, each on its own.
  // why: the lock is transaction-level so a crash can never leave it held; the run budget ends the work before the transaction can time out.
  return prisma.$transaction(
    async (lockHolder) => {
      const [{ locked }] = await lockHolder.$queryRaw`SELECT pg_try_advisory_xact_lock(hashtext(${JOB_LOCK_KEY})) AS locked`;
      if (!locked) {
        logger.info('[platform-billing] another instance holds the job lock; run skipped');
        return null;
      }
      return runJobSteps(prisma, context);
    },
    { timeout: JOB_LOCK_TIMEOUT_MS, maxWait: JOB_LOCK_MAX_WAIT_MS },
  );
}
