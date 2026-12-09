import { AppError, ConflictAppError } from '../errors/app-error.js';
import { PLATFORM_PLAN_ERRORS, PURCHASABLE_TIERS, normalizeTier } from '../constants/platform-plan.js';
import { BUSINESS_TIMEZONE } from '../constants/subscription.js';
import { civilDateInTimeZone } from '../helpers/date-helpers.js';

const DATE_PART_LENGTH = 2;

// Rejects tiers that cannot be bought through Asaas (FREE, BETA, unknown).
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

// Blocks plan changes on rows without an Asaas subscription or whose checkout was never paid.
export function assertHasPaidSubscription(subscription) {
  if (subscription.asaasSubscriptionId && !subscription.checkoutPendingSince) return;
  const { code, messageCode } = PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION;
  throw new ConflictAppError({
    error: code,
    messageCode,
    message: 'This plan is not billed through a paid subscription.',
    details: {},
  });
}

// Loads the trainer with the user fields Asaas needs, or throws 404 trainer.notFound.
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
  const subscription = await prisma.platformSubscription.findUnique({
    where: { trainerId },
  });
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

// Formats an instant as the YYYY-MM-DD day Asaas expects: the calendar day in America/Sao_Paulo, whatever the server time zone.
export function formatDateForAsaas(date) {
  const { year, month, day } = civilDateInTimeZone(date, BUSINESS_TIMEZONE);
  const pad = (part) => String(part).padStart(DATE_PART_LENGTH, '0');
  return `${year}-${pad(month)}-${pad(day)}`;
}

// Reference stored on the Asaas subscription: the tier it pays for and its trainer.
export function buildExternalReference(tier, trainerId) {
  return `tier:${tier}:trainer:${trainerId}`;
}

// Reads the tier a subscription reference pays for (a retired PLATINUM reference reads as PRO), or null when it is missing or malformed.
export function parseTierFromExternalReference(externalReference) {
  if (!externalReference) return null;
  const match = externalReference.match(/^tier:([A-Z]+):trainer:/);
  return match ? normalizeTier(match[1]) : null;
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
