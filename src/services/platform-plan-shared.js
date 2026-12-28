import { AppError, ConflictAppError } from '../errors/app-error.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, PURCHASABLE_TIERS, isPaidTier } from '../constants/platform-plan.js';
import { BUSINESS_TIMEZONE } from '../constants/subscription.js';
import { civilDateInTimeZone } from '../helpers/date-helpers.js';
import { hasBillingSubscription } from '../helpers/platform-billing.js';

const DATE_PART_LENGTH = 2;

// Builds the AppError of a PLATFORM_PLAN_ERRORS definition.
export function planError(definition, message) {
  return new AppError({ httpStatus: definition.status, error: definition.code, messageCode: definition.messageCode, message });
}

// Rejects tiers that cannot be bought (FREE, BETA, the retired PLATINUM, unknown).
export function validateTierUpgradeable(tier) {
  if (!PURCHASABLE_TIERS.includes(tier)) {
    throw new AppError({
      httpStatus: 400,
      error: 'INVALID_TIER',
      messageCode: 'platformPlan.invalidTier',
      message: 'Invalid plan tier.',
    });
  }
}

// Whether the row holds a paid subscription: linked to a provider with its checkout closed.
export function isLinkedAndPaid(subscription) {
  return hasBillingSubscription(subscription) && !subscription.checkoutPendingSince;
}

// Whether the row is a BETA plan that keeps a bought tier waiting for the paid period to start.
function isBetaWithBoughtTier(subscription) {
  return subscription.tier === PLATFORM_PLAN_TIERS.BETA && Boolean(subscription.pendingTier);
}

// Whether the row already pays a subscription: for a paid tier, or a BETA trainer's plan that starts after the beta.
export function hasPaidSubscription(subscription) {
  if (!isLinkedAndPaid(subscription)) return false;
  return isPaidTier(subscription.tier) || isBetaWithBoughtTier(subscription);
}

// Blocks plan changes on rows without a paid subscription or whose checkout was never paid.
export function assertHasPaidSubscription(subscription) {
  if (isLinkedAndPaid(subscription)) return;
  const { code, messageCode } = PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION;
  throw new ConflictAppError({
    error: code,
    messageCode,
    message: 'This plan is not billed through a paid subscription.',
    details: {},
  });
}

// Blocks changes of a row billed by Asaas before the move: only Stripe subscriptions can be managed now.
export function assertStripeSubscription(subscription) {
  if (subscription.stripeSubscriptionId) return;
  throw planError(PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION, 'This plan is not billed through a Stripe subscription.');
}

// Loads the trainer with the user fields the payment provider needs, or throws 404 trainer.notFound.
export async function findTrainerWithUser(prisma, trainerId) {
  const trainer = await prisma.trainer.findUnique({
    where: { id: trainerId },
    include: { user: { select: { firstName: true, lastName: true, email: true } } },
  });
  if (!trainer) {
    throw new AppError({
      httpStatus: 404,
      error: 'TRAINER_NOT_FOUND',
      messageCode: 'trainer.notFound',
      message: 'Trainer profile not found.',
    });
  }
  return trainer;
}

// Loads the subscription row of the trainer, or throws 404 when there is none.
export async function requireActiveSubscription(prisma, trainerId) {
  const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
  if (!subscription) {
    throw new AppError({
      httpStatus: 404,
      error: 'SUBSCRIPTION_NOT_FOUND',
      messageCode: 'platformPlan.invalidTier',
      message: 'No active subscription found.',
    });
  }
  return subscription;
}

// Returns the subscription row of the trainer, creating the FREE one a trainer without a row starts from.
export function ensureSubscriptionRow(prisma, trainerId) {
  return prisma.platformSubscription.upsert({
    where: { trainerId },
    create: { trainerId, tier: PLATFORM_PLAN_TIERS.FREE, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE },
    update: {},
  });
}

// Formats an instant as its YYYY-MM-DD calendar day in America/Sao_Paulo, whatever the server time zone.
export function formatBusinessDay(date) {
  const { year, month, day } = civilDateInTimeZone(date, BUSINESS_TIMEZONE);
  const pad = (part) => String(part).padStart(DATE_PART_LENGTH, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

// Throws 409 alreadyOnTier: the trainer asked for the plan they already have.
export function throwAlreadyOnTier() {
  throw new AppError({
    httpStatus: 409,
    error: 'ALREADY_ON_TIER',
    messageCode: 'platformPlan.alreadyOnTier',
    message: 'You are already on this plan.',
  });
}

// Runs a cleanup step whose own failure must not replace the error the caller is about to rethrow.
export async function attemptCleanup(cleanup) {
  try {
    await cleanup();
  } catch {
    // why: the caller rethrows the error that started the cleanup; a second failure here would hide it.
  }
}

// Builds the 409 of a plan that another request (or a webhook) changed while this one was working on it.
export function planChangedConflict() {
  return planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT, 'Your plan changed in the meantime. Reload and try again.');
}
