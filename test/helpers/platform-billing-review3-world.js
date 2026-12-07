import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { wrapBillingPrisma } from './platform-billing-review-world.js';

export const CHANGE_NOT_ALLOWED = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.status,
  error: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.messageCode,
});

export const RESOURCE_CONFLICT = Object.freeze({ httpStatus: 409, messageCode: 'resource.conflict' });

// Row state the billing job (or a revoked payment) leaves behind when it moves a paid plan to FREE.
export const MOVED_TO_FREE = Object.freeze({
  tier: PLATFORM_PLAN_TIERS.FREE,
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  cancelAtPeriodEnd: false,
  pendingTier: null,
  pendingUpgradePaymentId: null,
});

/**
 * Wraps the prisma of a billing world so a concurrent write lands right after the first read of a subscription row.
 * @param {{ prisma: object }} world - the world of `createBillingWorld()`
 * @param {(row: object) => Promise<unknown>} concurrentWrite - runs once, after the first `findUnique`/`findFirst` that found a row
 * @returns {object} a prisma stand-in for the request that loses the race
 */
export function prismaWithWriteAfterFirstRead(world, concurrentWrite) {
  let written = false;
  const readThenWrite = async (original, args) => {
    const row = await original(args);
    if (!written && row) {
      written = true;
      await concurrentWrite(row);
    }
    return row;
  };
  return wrapBillingPrisma(world.prisma, {
    overrides: { platformSubscription: { findFirst: readThenWrite, findUnique: readThenWrite } },
  });
}

// Overwrites columns of the trainer's subscription row the way another request, the job or a webhook would.
export function writeSubscription(world, trainerId, data) {
  return world.prisma.platformSubscription.update({ where: { trainerId }, data });
}
