import { AppError, ValidationAppError } from '../errors/app-error.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  GUARANTEE_DAYS,
  GUARANTEE_MAX_AI_ACTIONS,
  GUARANTEE_MAX_AI_MESSAGES,
  GUARANTEE_REASONS,
  PLAN_LIMITS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PURCHASABLE_TIERS,
  ASAAS_UNLINK_DATA,
  NO_UPGRADE_TO_UNDO,
  TRIAL_AI_ACTIONS_PER_STUDENT,
  TRIAL_AI_ACTIONS_TRAINER_CAP,
  TRIAL_AI_MESSAGES_PER_DAY,
  isPaidTier,
  getBillingMonth,
} from '../constants/platform-plan.js';
import {
  getBillingSettings,
  getPlanPrice,
  hasBillingSubscription,
  isBillingEnabledForTrainer,
  nextFounderEligibleUntil,
  resolveFounderState,
} from '../helpers/platform-billing.js';
import { BUSINESS_TIMEZONE } from '../constants/subscription.js';
import { civilDateInTimeZone, formatDateOnly, zonedWallClockToInstant } from '../helpers/date-helpers.js';
import { assertEmailVerified } from './email-verified-guard.js';
import { CollaboratorErrorCode, CollaboratorMessageCode } from '../constants/collaborator.js';

const FREE_TIER = 'FREE';
const FREE_LIMITS = PLAN_LIMITS.FREE;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Row data that forgets the provider subscription and its billing terms once a plan stops being billed.
const RELEASED_BILLING_LINK = Object.freeze({
  asaasSubscriptionId: null,
  stripeSubscriptionId: null,
  stripeCheckoutSessionId: null,
  stripePendingInvoiceId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  founderPricing: false,
});

// Keeps the students who trained most recently; the ones who never trained come last, newest link first.
const MOST_RECENTLY_ACTIVE_FIRST = Object.freeze([
  { lastWorkoutAt: { sort: 'desc', nulls: 'last' } },
  { createdAt: 'desc' },
]);

// iArnold allowance that replaces the tier's own while the trainer is on the free trial.
const TRIAL_AI_LIMITS = Object.freeze({
  aiActionsPerStudent: TRIAL_AI_ACTIONS_PER_STUDENT,
  aiActionsTrainerCap: TRIAL_AI_ACTIONS_TRAINER_CAP,
});

// Whether the subscription status is the free trial.
function isTrialing(status) {
  return status === PLATFORM_SUBSCRIPTION_STATUSES.TRIALING;
}

// Limits the subscription grants: the tier's own, with the smaller iArnold allowance while on the free trial.
function resolveEffectiveLimits(subscription) {
  const tierLimits = PLAN_LIMITS[subscription.tier] ?? FREE_LIMITS;
  return isTrialing(subscription.status) ? { ...tierLimits, ...TRIAL_AI_LIMITS } : tierLimits;
}

// Period filter of the AI usage that counts against the caps: the whole trial while TRIALING, else the current billing month.
export function aiUsagePeriodFilter(status) {
  // why: a trial can cross a month boundary, and a monthly reset would hand a second allowance to a free account.
  return isTrialing(status) ? {} : { billingMonth: getBillingMonth() };
}

// Turns the unlimited marker of a plan limit into the null the API answers.
function finiteOrNull(value) {
  return value === Infinity ? null : value;
}

// Serializes an instant as an ISO string, keeping null.
function toIsoOrNull(date) {
  return date ? new Date(date).toISOString() : null;
}

function throwPlanError(errorDef, details) {
  throw new AppError({
    httpStatus: errorDef.status,
    error: errorDef.code,
    messageCode: errorDef.messageCode,
    message: errorDef.code
      .split('_')
      .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
      .join(' '),
    details,
  });
}

// Detaches an invite-granted tier from the unpaid Asaas link; the tier is kept.
async function detachUnbilledTier(prisma, trainerId, subscription) {
  await prisma.platformSubscription.update({ where: { trainerId }, data: ASAAS_UNLINK_DATA });
  return {
    tier: subscription.tier,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    limits: PLAN_LIMITS[subscription.tier] ?? FREE_LIMITS,
    subscription: { ...subscription, ...ASAAS_UNLINK_DATA },
  };
}

// Downgrades a paid tier to FREE once the past-due grace period has run out.
async function downgradeToFree(prisma, trainerId, subscription) {
  await prisma.platformSubscription.update({
    where: { trainerId },
    data: {
      tier: FREE_TIER,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      asaasSubscriptionId: null,
    },
  });
  await enforceStudentCapAfterDowngrade(prisma, trainerId);
  return {
    tier: FREE_TIER,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    limits: FREE_LIMITS,
    subscription: { ...subscription, tier: FREE_TIER, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE },
  };
}

// Resolves an expired grace period: paid tiers fall to FREE, invite-granted tiers just lose the Asaas link.
function expireGracePeriod(prisma, trainerId, subscription) {
  if (isPaidTier(subscription.tier)) return downgradeToFree(prisma, trainerId, subscription);
  return detachUnbilledTier(prisma, trainerId, subscription);
}

export async function getTrainerPlan(prisma, trainerId) {
  const subscription = await prisma.platformSubscription.findUnique({
    where: { trainerId },
  });

  if (!subscription) {
    return {
      tier: FREE_TIER,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      limits: FREE_LIMITS,
      subscription: null,
    };
  }

  // why: with platform billing on, the billing job owns the past-due downgrade (it also emails and starts the founder countdown); Stripe owns it for Stripe rows.
  if (
    subscription.status === PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE &&
    subscription.pastDueSince !== null &&
    !subscription.stripeSubscriptionId &&
    !(await isBillingEnabledForTrainer(prisma, trainerId))
  ) {
    const daysPastDue = (Date.now() - subscription.pastDueSince.getTime()) / MS_PER_DAY;
    if (daysPastDue >= PAST_DUE_GRACE_DAYS) {
      return expireGracePeriod(prisma, trainerId, subscription);
    }
  }

  return {
    tier: subscription.tier,
    status: subscription.status,
    limits: resolveEffectiveLimits(subscription),
    subscription,
  };
}

export async function assertStudentCap(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);

  if (limits.studentCap === Infinity) return;

  const activeCount = await prisma.trainerStudent.count({
    where: { trainerId, activeOnPlan: true },
  });

  if (activeCount >= limits.studentCap) {
    throwPlanError(PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED, {
      current: activeCount,
      cap: limits.studentCap,
    });
  }
}

export async function assertCanUseBranding(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);

  if (!limits.branding) {
    throwPlanError(PLATFORM_PLAN_ERRORS.BRANDING_NOT_AVAILABLE);
  }
}

// Whether a plan's limits let its trainer have collaborators (DIAMOND and BETA).
export function allowsCollaborators(limits) {
  return (limits?.collaboratorCap ?? 0) > 0;
}

// Builds the 403 collaborator.planRequired answered to a trainer whose plan has no collaborators.
export function collaboratorPlanRequiredError() {
  return new AppError({
    httpStatus: 403,
    error: CollaboratorErrorCode.PLAN_REQUIRED,
    messageCode: CollaboratorMessageCode.PLAN_REQUIRED,
    message: 'Collaborators are available on the Diamond plan.',
    details: {},
  });
}

// Throws 403 collaborator.planRequired unless the trainer's plan allows collaborators.
export async function assertCanUseCollaborators(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);
  if (!allowsCollaborators(limits)) throw collaboratorPlanRequiredError();
}

// Serializes plan limits as the API answers them (null for unlimited).
export function serializePlanLimits(limits) {
  return {
    studentCap: finiteOrNull(limits.studentCap),
    aiActionsPerStudent: finiteOrNull(limits.aiActionsPerStudent),
    aiActionsTrainerCap: finiteOrNull(limits.aiActionsTrainerCap),
    branding: limits.branding,
    championships: limits.championships,
    collaboratorCap: limits.collaboratorCap ?? 0,
  };
}

export async function assertCanCreateChallenge(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);

  if (!limits.championships) {
    throwPlanError(PLATFORM_PLAN_ERRORS.CHAMPIONSHIPS_NOT_AVAILABLE);
  }
}

// Throws 403 emailVerification.required unless the trainer's user has a verified email (AI has a real cost per call).
async function assertTrainerEmailVerified(prisma, trainerId) {
  const trainer = await prisma.trainer.findUnique({ where: { id: trainerId }, select: { userId: true } });
  await assertEmailVerified(prisma, trainer?.userId);
}

// Instant at which the current day started in America/Sao_Paulo, whatever the time zone of the process.
function startOfBusinessDay(now) {
  return zonedWallClockToInstant(civilDateInTimeZone(now, BUSINESS_TIMEZONE), BUSINESS_TIMEZONE);
}

/**
 * Throws 403 aiTrialDailyLimit when a subscription with this status is on the free trial and its messages of the day go over the cap.
 * @param {object} prisma
 * @param {string} trainerId
 * @param {string} status - status of the trainer's subscription
 * @param {{ now: Date, includesThisMessage: boolean }} options - `includesThisMessage` when the message being checked is already recorded
 */
async function assertDailyMessagesWithinTrialCap(prisma, trainerId, status, { now, includesThisMessage }) {
  if (!isTrialing(status)) return;
  const sentToday = await prisma.aiMessageEvent.count({
    where: { trainerId, createdAt: { gte: startOfBusinessDay(now) } },
  });
  const messagesWithThisOne = includesThisMessage ? sentToday : sentToday + 1;
  if (messagesWithThisOne > TRIAL_AI_MESSAGES_PER_DAY) {
    throwPlanError(PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT, { used: sentToday, cap: TRIAL_AI_MESSAGES_PER_DAY });
  }
}

// Throws 403 aiTrialDailyLimit once a trainer on the free trial has sent the daily cap of iArnold messages (day of America/Sao_Paulo).
export async function assertTrialDailyMessages(prisma, trainerId, now = new Date()) {
  const { status } = await getTrainerPlan(prisma, trainerId);
  await assertDailyMessagesWithinTrialCap(prisma, trainerId, status, { now, includesThisMessage: false });
}

// Throws 403 aiActionsExceeded once the student or the trainer used up the iArnold actions of the plan's period.
async function assertAiActionsWithinCaps(prisma, trainerId, studentId, { limits, status }) {
  const usagePeriod = aiUsagePeriodFilter(status);

  if (studentId !== null && limits.aiActionsPerStudent !== Infinity) {
    const studentUsed = await prisma.aiUsageEvent.count({
      where: { trainerId, studentId, ...usagePeriod },
    });

    if (studentUsed >= limits.aiActionsPerStudent) {
      throwPlanError(PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED, {
        used: studentUsed,
        remaining: 0,
        cap: limits.aiActionsPerStudent,
        scope: 'student',
      });
    }
  }

  if (limits.aiActionsTrainerCap !== null) {
    const trainerUsed = await prisma.aiUsageEvent.count({
      where: { trainerId, ...usagePeriod },
    });

    if (trainerUsed >= limits.aiActionsTrainerCap) {
      throwPlanError(PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED, {
        used: trainerUsed,
        remaining: 0,
        cap: limits.aiActionsTrainerCap,
        scope: 'trainer',
      });
    }
  }
}

// Records one iArnold message of the trainer, then refuses it while on the free trial when the day's messages go over the cap.
async function recordMessageWithinTrialCap(prisma, trainerId, status) {
  await prisma.aiMessageEvent.create({ data: { trainerId } });
  // why: insert-then-count, so concurrent messages each see the others and the cap cannot be overrun; refused attempts stay recorded.
  await assertDailyMessagesWithinTrialCap(prisma, trainerId, status, { now: new Date(), includesThisMessage: true });
}

/**
 * Throws unless the trainer may run an AI action now: plan and usage caps first, then a verified email (so its refusal records nothing), then the trial's daily message cap.
 * @param {object} prisma
 * @param {string} trainerId
 * @param {string | null} [studentId]
 * @param {{ recordMessage?: boolean }} [options] - `recordMessage` on the entry call of a turn records the trainer's message and applies the
 *   daily cap of the trial; the re-checks inside a turn leave it off
 */
export async function assertCanUseAi(prisma, trainerId, studentId = null, { recordMessage = false } = {}) {
  const { limits, status } = await getTrainerPlan(prisma, trainerId);

  if (limits.aiActionsPerStudent === 0 && limits.aiActionsTrainerCap === 0) {
    throwPlanError(PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE);
  }

  await assertAiActionsWithinCaps(prisma, trainerId, studentId, { limits, status });
  await assertTrainerEmailVerified(prisma, trainerId);
  if (recordMessage) await recordMessageWithinTrialCap(prisma, trainerId, status);
}

export async function recordAiAction(prisma, trainerId, studentId, action) {
  await prisma.aiUsageEvent.create({
    data: {
      trainerId,
      studentId: studentId ?? null,
      action,
      billingMonth: getBillingMonth(),
    },
  });
}

export async function assertStudentActiveOnPlan(prisma, trainerId, studentId) {
  const link = await prisma.trainerStudent.findUnique({
    where: { trainerId_studentId: { trainerId, studentId } },
    select: { activeOnPlan: true },
  });

  if (!link || !link.activeOnPlan) {
    throwPlanError(PLATFORM_PLAN_ERRORS.STUDENT_BLOCKED_ON_PLAN, {
      studentId,
    });
  }
}

/**
 * Build the `platformPlan` payload for the /me response.
 *
 * Returns the combined plan + usage summary for the given trainer ID.
 * Never returns null — callers are responsible for guard-checking that a
 * Trainer record exists before calling this function.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {string} trainerId - Internal Trainer.id (not userId)
 */
export async function buildPlatformPlanForMe(prisma, trainerId) {
  const { tier, status, limits, subscription } = await getTrainerPlan(prisma, trainerId);

  const [activeStudentCount, blockedStudentCount, aiUsageByStudent] = await Promise.all([
    prisma.trainerStudent.count({ where: { trainerId, activeOnPlan: true } }),
    prisma.trainerStudent.count({ where: { trainerId, activeOnPlan: false } }),
    prisma.aiUsageEvent.groupBy({
      by: ['studentId'],
      where: { trainerId, ...aiUsagePeriodFilter(status) },
      _count: { _all: true },
    }),
  ]);

  const totalAiActions = aiUsageByStudent.reduce((sum, row) => sum + row._count._all, 0);
  const billingFields = await buildPlanBillingFields(prisma, subscription, trainerId);

  return {
    tier,
    status,
    currentPeriodStart: subscription?.currentPeriodStart ?? null,
    currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
    cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
    ...billingFields,
    limits: serializePlanLimits(limits),
    usage: {
      students: {
        active: activeStudentCount,
        blocked: blockedStudentCount,
        cap: finiteOrNull(limits.studentCap),
      },
      aiActions: {
        total: totalAiActions,
        byStudent: aiUsageByStudent.map((row) => ({
          studentId: row.studentId,
          count: row._count._all,
        })),
      },
    },
  };
}

// Blocks the active students over the plan cap, keeping the ones who trained most recently.
export async function enforceStudentCapAfterDowngrade(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);

  if (limits.studentCap === Infinity) return;

  const activeStudents = await prisma.trainerStudent.findMany({
    where: { trainerId, activeOnPlan: true },
    orderBy: MOST_RECENTLY_ACTIVE_FIRST,
    select: { trainerId: true, studentId: true },
  });

  const toBlock = activeStudents.slice(limits.studentCap);
  if (toBlock.length === 0) return;

  await prisma.trainerStudent.updateMany({
    where: {
      trainerId,
      studentId: { in: toBlock.map((link) => link.studentId) },
    },
    data: { activeOnPlan: false },
  });
}

// Reactivates blocked students, the ones who trained most recently first, until the active count reaches the plan cap.
export async function reactivateStudentsUpToCap(prisma, trainerId) {
  const { limits } = await getTrainerPlan(prisma, trainerId);

  const activeCount = await prisma.trainerStudent.count({
    where: { trainerId, activeOnPlan: true },
  });
  const freeSlots = limits.studentCap === Infinity ? Infinity : limits.studentCap - activeCount;
  if (freeSlots <= 0) return;

  const blockedStudents = await prisma.trainerStudent.findMany({
    where: { trainerId, activeOnPlan: false },
    orderBy: MOST_RECENTLY_ACTIVE_FIRST,
    select: { studentId: true },
    ...(freeSlots === Infinity ? {} : { take: freeSlots }),
  });
  const toReactivate = blockedStudents.slice(0, freeSlots);
  if (toReactivate.length === 0) return;

  await prisma.trainerStudent.updateMany({
    where: { trainerId, studentId: { in: toReactivate.map((link) => link.studentId) } },
    data: { activeOnPlan: true },
  });
}

// Billing type of the most recent charge of a subscription that is linked to a payment provider, or null.
async function findPaymentMethod(prisma, subscription) {
  if (!hasBillingSubscription(subscription)) return null;
  const lastPayment = await prisma.platformSubscriptionPayment.findFirst({
    where: { subscriptionId: subscription.id },
    orderBy: { createdAt: 'desc' },
    select: { billingType: true },
  });
  if (lastPayment) return { billingType: lastPayment.billingType };
  // why: a Stripe subscription only exists once Checkout saved a card (a BETA trial has no payment until the beta ends).
  return subscription.stripeSubscriptionId ? { billingType: ASAAS_BILLING_TYPES.CREDIT_CARD } : null;
}

// Whether the row is a BETA plan that already paid the first charge of a tier that only starts with its paid period.
export function isBetaWithPaidPlanWaiting(subscription) {
  return (
    subscription.tier === PLATFORM_PLAN_TIERS.BETA &&
    hasBillingSubscription(subscription) &&
    !subscription.checkoutPendingSince &&
    Boolean(subscription.pendingTier)
  );
}

// Whether a refund of the row's payment of the current period would take a plan away: a paid tier, or a plan a BETA row bought early.
export function holdsRevocablePlan(subscription) {
  return isPaidTier(subscription.tier) || isBetaWithPaidPlanWaiting(subscription);
}

const NO_GUARANTEE = Object.freeze({ eligible: false, endsAt: null, payment: null, reason: null });
const EVER_PAID_STATUSES = Object.freeze([ASAAS_PAYMENT_STATUSES.CONFIRMED, ASAAS_PAYMENT_STATUSES.REFUNDED]);

// Whether the row is a paid plan the guarantee could give the money back for: linked to a provider, already paid, revocable, and of a trainer billing is on for.
async function canHoldGuarantee(prisma, subscription) {
  if (!hasBillingSubscription(subscription) || subscription.checkoutPendingSince) return false;
  if (!holdsRevocablePlan(subscription)) return false;
  return isBillingEnabledForTrainer(prisma, subscription.trainerId);
}

// Every payment the subscription ever had paid, refunded ones included.
function findEverPaidPayments(prisma, subscription) {
  return prisma.platformSubscriptionPayment.findMany({
    where: { subscriptionId: subscription.id, status: { in: [...EVER_PAID_STATUSES] } },
  });
}

// The single payment of the list when it is confirmed with a payment instant, or null.
function onlyConfirmedPayment(everPaid) {
  if (everPaid.length !== 1) return null;
  const [payment] = everPaid;
  return payment.status === ASAAS_PAYMENT_STATUSES.CONFIRMED && payment.paidAt ? payment : null;
}

// Why the iArnold actions or messages of the trainer since the payment take the guarantee away, or null while within its limits.
async function aiUseBeyondGuarantee(prisma, trainerId, paidAt) {
  const sincePaying = { where: { trainerId, createdAt: { gte: paidAt } } };
  const [actionsSincePaying, messagesSincePaying] = await Promise.all([
    prisma.aiUsageEvent.count(sincePaying),
    prisma.aiMessageEvent.count(sincePaying),
  ]);
  if (actionsSincePaying > GUARANTEE_MAX_AI_ACTIONS) return GUARANTEE_REASONS.AI_ACTIONS_EXCEEDED;
  if (messagesSincePaying > GUARANTEE_MAX_AI_MESSAGES) return GUARANTEE_REASONS.AI_MESSAGES_EXCEEDED;
  return null;
}

/**
 * Resolves the 7-day guarantee of a subscription together with the payment it would refund.
 * @param {object} prisma
 * @param {object | null} subscription - the row of the plan, or null
 * @param {Date} [now]
 * @returns {Promise<{ eligible: boolean, endsAt: Date | null, payment: object | null, reason: string | null }>} `payment` is only set while
 *   eligible; `reason` (GUARANTEE_REASONS) says why a plan that paid is not eligible, null while eligible or when nothing was paid
 */
export async function resolveGuarantee(prisma, subscription, now = new Date()) {
  if (!(await canHoldGuarantee(prisma, subscription))) return NO_GUARANTEE;
  const everPaid = await findEverPaidPayments(prisma, subscription);
  if (everPaid.length > 1) return { ...NO_GUARANTEE, reason: GUARANTEE_REASONS.OTHER_PAYMENT };
  const payment = onlyConfirmedPayment(everPaid);
  if (!payment) return NO_GUARANTEE;
  const endsAt = new Date(payment.paidAt.getTime() + GUARANTEE_DAYS * MS_PER_DAY);
  if (now.getTime() >= endsAt.getTime()) return { eligible: false, endsAt, payment: null, reason: GUARANTEE_REASONS.WINDOW_ENDED };
  const reason = await aiUseBeyondGuarantee(prisma, subscription.trainerId, payment.paidAt);
  return { eligible: reason === null, endsAt, payment: reason === null ? payment : null, reason };
}

// Whether cancelling now refunds the first payment (7 days after it, at most 20 iArnold actions and 50 messages since, a single payment ever paid) and when that ends.
export async function getGuarantee(prisma, subscription, now = new Date()) {
  const { eligible, endsAt } = await resolveGuarantee(prisma, subscription, now);
  return { eligible, endsAt };
}

// Billing fields of the plan of the trainer from its subscription row (or null), with the reason the guarantee does not apply kept apart.
async function resolvePlanBilling(prisma, subscription, trainerId) {
  const settings = getBillingSettings();
  const billingEnabled = await isBillingEnabledForTrainer(prisma, trainerId);
  const founder = resolveFounderState(subscription, new Date(), settings);
  const isBeta = subscription?.tier === PLATFORM_PLAN_TIERS.BETA;
  const priceAmount = subscription?.priceAmount ?? null;
  const guarantee = await resolveGuarantee(prisma, subscription);
  const fields = {
    billingEnabled,
    billingCycle: subscription?.billingCycle ?? null,
    priceAmount: priceAmount === null ? null : Number(priceAmount),
    trialEndsAt: toIsoOrNull(subscription?.trialEndsAt),
    betaEndsAt: isBeta ? toIsoOrNull(settings.betaEndsAt) : null,
    pendingTier: subscription?.pendingTier ?? null,
    founder: { ...founder, expiresAt: toIsoOrNull(founder.expiresAt) },
    paymentMethod: await findPaymentMethod(prisma, subscription),
    guarantee: { eligible: guarantee.eligible, endsAt: toIsoOrNull(guarantee.endsAt) },
  };
  return { fields, guaranteeReason: guarantee.reason };
}

// Builds the billing fields shared by GET /trainer/platform-plan and /me.platformPlan from the subscription row (or null) of the trainer.
export async function buildPlanBillingFields(prisma, subscription, trainerId = subscription?.trainerId) {
  const { fields } = await resolvePlanBilling(prisma, subscription, trainerId);
  return fields;
}

// Builds the billing fields of GET /trainer/platform-plan: those of /me plus whether a checkout is still open and why the guarantee does not apply.
export async function buildTrainerPlanBillingFields(prisma, subscription, trainerId = subscription?.trainerId) {
  const { fields, guaranteeReason } = await resolvePlanBilling(prisma, subscription, trainerId);
  return { ...fields, checkoutPending: Boolean(subscription?.checkoutPendingSince), guaranteeReason };
}

// Describes one purchasable plan of the catalog: list and effective prices per cycle and its limits.
function describeCatalogPlan(tier, founderEligible, settings) {
  const monthly = getPlanPrice(tier, ASAAS_CYCLES.MONTHLY, founderEligible, settings);
  const yearly = getPlanPrice(tier, ASAAS_CYCLES.YEARLY, founderEligible, settings);
  const limits = PLAN_LIMITS[tier];
  return {
    tier,
    founderApplied: monthly.founderApplied,
    monthly: { listAmount: monthly.listAmount, amount: monthly.amount },
    yearly: { listAmount: yearly.listAmount, amount: yearly.amount },
    limits: {
      studentCap: finiteOrNull(limits.studentCap),
      aiActionsPerStudent: finiteOrNull(limits.aiActionsPerStudent),
      aiActionsTrainerCap: finiteOrNull(limits.aiActionsTrainerCap),
    },
  };
}

// Lists the purchasable plans with the prices this trainer would pay (founder price when eligible) and the trial length.
export async function getPlanCatalog(prisma, trainerId) {
  const settings = getBillingSettings();
  const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
  const founder = resolveFounderState(subscription, new Date(), settings);
  return {
    trialDays: settings.trialDays,
    plans: PURCHASABLE_TIERS.map((tier) => describeCatalogPlan(tier, founder.eligible, settings)),
  };
}

// Throws 400 validation.failed unless every chosen student is linked to the trainer.
async function assertStudentsLinkedToTrainer(prisma, trainerId, studentIds) {
  const linkedCount = await prisma.trainerStudent.count({ where: { trainerId, studentId: { in: studentIds } } });
  if (linkedCount === studentIds.length) return;
  throw new ValidationAppError({
    message: 'Every student must be linked to the trainer.',
    details: [{ field: 'studentIds', message: 'contains a student that is not linked to the trainer' }],
  });
}

// Makes exactly the chosen students active on the plan (the others are paused); refuses more students than the cap.
export async function setActiveStudents(prisma, trainerId, studentIds) {
  const chosenIds = [...new Set(studentIds)];
  const { limits } = await getTrainerPlan(prisma, trainerId);
  if (chosenIds.length > limits.studentCap) {
    throwPlanError(PLATFORM_PLAN_ERRORS.ACTIVE_STUDENTS_OVER_CAP, { requested: chosenIds.length, cap: limits.studentCap });
  }
  await assertStudentsLinkedToTrainer(prisma, trainerId, chosenIds);

  await prisma.$transaction([
    prisma.trainerStudent.updateMany({ where: { trainerId, studentId: { in: chosenIds } }, data: { activeOnPlan: true } }),
    prisma.trainerStudent.updateMany({ where: { trainerId, studentId: { notIn: chosenIds } }, data: { activeOnPlan: false } }),
  ]);

  const linkedTotal = await prisma.trainerStudent.count({ where: { trainerId } });
  return { active: chosenIds.length, blocked: linkedTotal - chosenIds.length, cap: finiteOrNull(limits.studentCap) };
}

/**
 * Moves a subscription to FREE and re-applies the student cap, only while the row still matches the state the caller read.
 * @param {object} prisma
 * @param {object} subscription - the row as it was read
 * @param {{ now?: Date, releaseBillingLink?: boolean, onlyIf?: object }} [options] - `releaseBillingLink` also forgets the provider
 *   subscription, the open checkout and its terms; `onlyIf` is the extra `where` the row must still satisfy
 * @returns {Promise<boolean>} false when the row had changed and nothing was written
 */
export async function downgradeSubscriptionToFree(prisma, subscription, { now = new Date(), releaseBillingLink = false, onlyIf = {} } = {}) {
  const { count } = await prisma.platformSubscription.updateMany({
    where: { ...onlyIf, id: subscription.id },
    data: {
      tier: FREE_TIER,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      pastDueSince: null,
      cancelAtPeriodEnd: false,
      pendingTier: null,
      pendingUpgradePaymentId: null,
      stripePendingInvoiceId: null,
      ...NO_UPGRADE_TO_UNDO,
      founderEligibleUntil: nextFounderEligibleUntil(subscription, now),
      ...(releaseBillingLink ? RELEASED_BILLING_LINK : {}),
    },
  });
  if (count === 0) return false;
  await enforceStudentCapAfterDowngrade(prisma, subscription.trainerId);
  return true;
}

const CYCLE_LABELS = Object.freeze({ [ASAAS_CYCLES.MONTHLY]: 'Mensal', [ASAAS_CYCLES.YEARLY]: 'Anual' });
const PAYMENT_DESCRIPTION_BRAND = 'Teufit';
const UPGRADE_LABEL = 'Mudança de plano';

// Describes a charge by a tier and a billing cycle: "Teufit PRO — Mensal".
function describeTierAndCycle(tier, billingCycle) {
  const parts = [PAYMENT_DESCRIPTION_BRAND];
  if (isPaidTier(tier)) parts.push(tier);
  const cycleLabel = CYCLE_LABELS[billingCycle];
  return cycleLabel ? `${parts.join(' ')} — ${cycleLabel}` : parts.join(' ');
}

// Describes a charge by the tier and cycle it paid for; a row stored without a tier falls back to those of its subscription today.
function describePayment(payment, subscription) {
  if (!payment.tier) return describeTierAndCycle(subscription.tier, subscription.billingCycle);
  if (payment.isUpgrade) return `${PAYMENT_DESCRIPTION_BRAND} ${payment.tier} — ${UPGRADE_LABEL}`;
  return describeTierAndCycle(payment.tier, payment.billingCycle);
}

// Lists the stored charges of the trainer's subscription, newest first, in the shape of GET /trainer/platform-plan/payments.
export async function listPlatformPayments(prisma, trainerId) {
  const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
  if (!subscription) return { payments: [] };
  const payments = await prisma.platformSubscriptionPayment.findMany({
    where: { subscriptionId: subscription.id },
    orderBy: [{ dueDate: 'desc' }, { createdAt: 'desc' }],
  });
  return {
    payments: payments.map((payment) => ({
      id: payment.id,
      description: describePayment(payment, subscription),
      amount: Number(payment.amount),
      billingType: payment.billingType,
      status: payment.status,
      dueDate: formatDateOnly(payment.dueDate),
      paidAt: toIsoOrNull(payment.paidAt),
      invoiceUrl: payment.invoiceUrl ?? null,
    })),
  };
}
