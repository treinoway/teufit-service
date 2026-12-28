import {
  BETA_NOTICE_DAYS,
  NO_UPGRADE_TO_UNDO,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_BILLING_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PAID_TIERS,
  TRIAL_NOTICE_DAYS,
} from '../constants/platform-plan.js';
import { addDays, billedSubscriptionsWhere, getBillingSettings, isBillingSwitchedOn } from '../helpers/platform-billing.js';
import { downgradeSubscriptionToFree, enforceStudentCapAfterDowngrade } from './platform-plan-service.js';
import { WITH_RECIPIENT, notifyOnce } from './platform-billing-notifications.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const JOB_LOCK_KEY = 'platform-billing-job';
const JOB_LOCK_TIMEOUT_MS = 10 * 60 * 1000;
const JOB_LOCK_MAX_WAIT_MS = 10 * 1000;
// The run stops starting new work this long before the lock's transaction times out, so the lock outlives the work in flight.
const JOB_LOCK_SAFETY_MARGIN_MS = 2 * 60 * 1000;
const JOB_RUN_BUDGET_MS = JOB_LOCK_TIMEOUT_MS - JOB_LOCK_SAFETY_MARGIN_MS;
// Rows Stripe bills are left to its webhooks (retries, final cancel, period end); the job keeps the legacy Asaas rows and unbilled ones.
const NOT_BILLED_BY_STRIPE = Object.freeze({ stripeSubscriptionId: null });
// Rows linked to no payment provider at all.
const NO_BILLING_LINK = Object.freeze({ asaasSubscriptionId: null, stripeSubscriptionId: null });

// Whole days left until the given instant, rounded up (2.1 days left counts as 3).
function daysLeftUntil(instant, now) {
  return Math.ceil((instant.getTime() - now.getTime()) / MS_PER_DAY);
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

// Moves a subscription to FREE only while it still is as the job read it, then emails the trainer once.
async function downgradeAndNotify(prisma, context, subscription, { reference, releaseBillingLink, onlyIf }) {
  const downgraded = await downgradeSubscriptionToFree(prisma, subscription, { now: context.now, releaseBillingLink, onlyIf });
  if (!downgraded) {
    context.logger.info({ trainerId: subscription.trainerId }, '[platform-billing] subscription changed after it was read; downgrade skipped');
    return;
  }
  await notifyOnce(prisma, context, subscription, {
    event: PLATFORM_BILLING_EVENTS.PLAN_DOWNGRADED,
    reference,
    send: (recipient) => context.emailHandler.sendPlatformPlanDowngradedEmail(recipient),
  });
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
      releaseBillingLink: false,
      onlyIf: { status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: subscription.trialEndsAt },
    }),
  );
}

// Ends the beta, once BETA_END_DATE has passed, for the BETA trainers with no paid plan bought (no Asaas or Stripe subscription).
async function endBeta(prisma, context) {
  const { betaEndsAt } = context.settings;
  if (!betaEndsAt || context.now.getTime() < betaEndsAt.getTime()) return 0;
  const betaTrainers = await prisma.platformSubscription.findMany({
    where: { tier: PLATFORM_PLAN_TIERS.BETA, ...NO_BILLING_LINK, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, betaTrainers, 'beta end', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `beta:${betaEndsAt.toISOString()}`,
      releaseBillingLink: false,
      onlyIf: { tier: PLATFORM_PLAN_TIERS.BETA, ...NO_BILLING_LINK },
    }),
  );
}

// State of a legacy BETA row that paid its first Asaas charge early: checkout closed, the bought tier waiting as pending (Stripe rows start with their first invoice).
const BETA_WITH_PAID_PLAN_WAITING = Object.freeze({
  tier: PLATFORM_PLAN_TIERS.BETA,
  asaasSubscriptionId: { not: null },
  checkoutPendingSince: null,
  pendingTier: { in: [...PAID_TIERS] },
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

// Ends the cancelled legacy subscriptions whose paid period is over (customer.subscription.deleted ends the Stripe ones).
async function endCancelledPeriods(prisma, context) {
  const ended = await prisma.platformSubscription.findMany({
    where: {
      cancelAtPeriodEnd: true,
      currentPeriodEnd: { lte: context.now },
      tier: { not: PLATFORM_PLAN_TIERS.FREE },
      ...NOT_BILLED_BY_STRIPE,
      ...context.billedOnly,
    },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, ended, 'cancel at period end', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `period:${subscription.currentPeriodEnd.toISOString()}`,
      releaseBillingLink: true,
      onlyIf: {
        cancelAtPeriodEnd: true,
        currentPeriodEnd: subscription.currentPeriodEnd,
        tier: subscription.tier,
        asaasSubscriptionId: subscription.asaasSubscriptionId,
      },
    }),
  );
}

// Downgrades the legacy subscriptions that stayed past due for the whole grace period (Stripe retries and cancels its own).
async function endPastDueGrace(prisma, context) {
  const graceCutoff = addDays(context.now, -PAST_DUE_GRACE_DAYS);
  const overdue = await prisma.platformSubscription.findMany({
    where: { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: { lte: graceCutoff }, ...NOT_BILLED_BY_STRIPE, ...context.billedOnly },
    include: WITH_RECIPIENT,
  });
  return forEachSubscription(context, overdue, 'past-due downgrade', (subscription) =>
    downgradeAndNotify(prisma, context, subscription, {
      reference: `past-due:${subscription.pastDueSince.toISOString()}`,
      releaseBillingLink: true,
      onlyIf: {
        status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE,
        pastDueSince: subscription.pastDueSince,
        asaasSubscriptionId: subscription.asaasSubscriptionId,
      },
    }),
  );
}

// State of a paid tier nobody is billed for: no provider link, no checkout open, yet billing terms that only a checkout writes.
const UNBILLED_PAID_TIER = Object.freeze({
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  ...NO_BILLING_LINK,
  checkoutPendingSince: null,
});

// Moves to FREE one paid tier left without billing, only while it still is as the job read it; no email is sent.
async function endUnbilledPaidTier(prisma, context, subscription) {
  const downgraded = await downgradeSubscriptionToFree(prisma, subscription, {
    now: context.now,
    releaseBillingLink: true,
    onlyIf: { ...UNBILLED_PAID_TIER, tier: subscription.tier },
  });
  if (!downgraded) return;
  context.logger.warn(
    { subscriptionId: subscription.id, trainerId: subscription.trainerId, tier: subscription.tier },
    '[platform-billing] paid tier without a billed subscription moved to FREE',
  );
}

// Sweeps the paid tiers left without billing (a payment confirmed after a downgrade, a lost link); admin grants carry no cycle or price and stay.
async function endUnbilledPaidTiers(prisma, context) {
  const unbilled = await prisma.platformSubscription.findMany({
    where: {
      ...UNBILLED_PAID_TIER,
      tier: { in: [...PAID_TIERS] },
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

// Emails the BETA trainers who bought no paid plan when the beta ends in one of the notice days.
async function sendBetaEndingNotices(prisma, context) {
  const { betaEndsAt } = context.settings;
  if (!betaEndsAt || context.now.getTime() >= betaEndsAt.getTime()) return 0;
  const daysLeft = daysLeftUntil(betaEndsAt, context.now);
  if (!BETA_NOTICE_DAYS.includes(daysLeft)) return 0;
  const betaTrainers = await prisma.platformSubscription.findMany({
    where: { tier: PLATFORM_PLAN_TIERS.BETA, ...NO_BILLING_LINK, ...context.billedOnly },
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

const JOB_STEPS = Object.freeze([
  ['trialsEnded', endExpiredTrials],
  ['betaPlansStarted', startPaidBetaPlans],
  ['betaEnded', endBeta],
  ['periodsEnded', endCancelledPeriods],
  ['pastDueDowngraded', endPastDueGrace],
  ['unbilledTiersEnded', endUnbilledPaidTiers],
  ['trialEndingNotices', sendTrialEndingNotices],
  ['betaEndingNotices', sendBetaEndingNotices],
  ['paymentFailedNotices', sendPaymentFailedNotices],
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
 * Runs the platform billing job: trials, beta, legacy period ends and past-due graces, unbilled tiers and billing emails (Stripe rows: webhooks).
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ now?: Date, stripe?: object, emailHandler: object, logger: object }} dependencies - the Stripe client is accepted for the
 *   cron wiring; no step calls Stripe
 * @returns {Promise<object|null>} how many subscriptions each step handled; null when billing is off or another instance holds the lock.
 *   In the admins mode every step only reads the subscriptions of admin trainers (`context.billedOnly`).
 */
export async function runPlatformBillingJob(prisma, { now = new Date(), emailHandler, logger }) {
  if (!isBillingSwitchedOn()) return null;
  const context = {
    now,
    settings: getBillingSettings(),
    billedOnly: billedSubscriptionsWhere(),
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
