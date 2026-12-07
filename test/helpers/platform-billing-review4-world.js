import { vi } from 'vitest';
import { PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_ERRORS } from '../../src/constants/platform-plan.js';
import { wrapBillingPrisma } from './platform-billing-review-world.js';

export const CHECKOUT_CONFLICT = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
});

// Lists the structured entries logged at error level that carry the orphan-payment alert marker.
export function orphanPaymentEntries(logger) {
  return logger.error.mock.calls
    .map(([entry]) => entry)
    .filter((entry) => entry?.event === PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT);
}

/**
 * Builds a spy-only prisma for the paths that run with platform billing off, where the exact call shape is the contract.
 * @param {{ subscription?: object | null, payment?: object | null }} [rows] - what the reads of each model answer
 * @returns {object} a prisma stand-in whose every method is a `vi.fn()`
 */
export function createSpyPrisma({ subscription = null, payment = null } = {}) {
  return {
    platformSubscription: {
      findFirst: vi.fn().mockResolvedValue(subscription),
      findUnique: vi.fn().mockResolvedValue(subscription),
      update: vi.fn().mockResolvedValue(subscription),
      updateMany: vi.fn().mockResolvedValue({ count: subscription ? 1 : 0 }),
    },
    platformSubscriptionPayment: {
      findUnique: vi.fn().mockResolvedValue(payment),
      updateMany: vi.fn().mockResolvedValue({ count: payment ? 1 : 0 }),
      upsert: vi.fn().mockResolvedValue(payment),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

/**
 * Wraps the prisma of a billing world so a test can see the where clause of every conditional write of a subscription row.
 * @param {{ prisma: object }} world - the world of `createBillingWorld()`
 * @returns {{ prisma: object, conditionalWrites: object[] }} the stand-in and the `updateMany` arguments it saw, in order
 */
export function prismaRecordingSubscriptionWrites(world) {
  const conditionalWrites = [];
  const record = (original, args) => {
    conditionalWrites.push(args);
    return original(args);
  };
  const prisma = wrapBillingPrisma(world.prisma, { overrides: { platformSubscription: { updateMany: record } } });
  return { prisma, conditionalWrites };
}
