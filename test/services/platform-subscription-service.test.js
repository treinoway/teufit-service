import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { cancelPlan } from '../../src/services/platform-subscription-service.js';
import { ASAAS_PAYMENT_STATUSES, PLAN_LIMITS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import { DAY_MS, activeStudentIds, createLogger, enableBilling, restoreBillingConfig, seedStudent } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, seedStripePaidTrainer, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const PAID_AT = new Date('2026-12-05T15:00:00.000Z');
const PERIOD_END = new Date('2027-01-05T15:00:00.000Z');
const INSIDE_GUARANTEE = new Date(PAID_AT.getTime() + 2 * DAY_MS);
const EIGHT_DAYS_AFTER_PAYING = new Date(PAID_AT.getTime() + 8 * DAY_MS);
const GUARANTEE_MAX_AI_ACTIONS = 20;
const PAID_STUDENT_COUNT = 5;
const REFUNDED_RESULT = Object.freeze({ cancelAtPeriodEnd: false, refunded: true });
const SCHEDULED_RESULT = Object.freeze({ cancelAtPeriodEnd: true, refunded: false });
const CHECKOUT_CONFLICT = {
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
};

describe('platform-subscription-service cancelPlan on Stripe', () => {
  let world;
  let stripe;
  let logger;
  let paid;

  const cancelWith = (prisma) => cancelPlan(prisma, stripe, paid.trainerId, logger);
  const storedSubscription = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const storedPayment = () => world.row('platformSubscriptionPayment', { id: 'payment-a-first' });
  const seedPaid = (spec = {}) => {
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PAID_AT, periodEnd: PERIOD_END, paidAt: PAID_AT, ...spec });
  };
  const seedAiActions = (count) => {
    for (let index = 0; index < count; index += 1) {
      world.insert('aiUsageEvent', { trainerId: paid.trainerId, studentId: null, action: 'chat', billingMonth: '2026-12', createdAt: INSIDE_GUARANTEE });
    }
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    useStripeConfig();
    enableBilling();
    world = createBillingWorld();
    stripe = createStripeFake();
    logger = createLogger();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
    restoreStripeConfig();
  });

  describe('inside the 7-day guarantee', () => {
    it('should refund with exactly the allowed iArnold actions since the payment', async () => {
      seedPaid();
      seedAiActions(GUARANTEE_MAX_AI_ACTIONS);

      await expect(cancelWith(world.prisma)).resolves.toEqual(REFUNDED_RESULT);
      expect(stripe.refunds.create).toHaveBeenCalledOnce();
    });

    it('should keep active only the students the FREE plan allows, the ones who trained most recently', async () => {
      seedPaid();
      for (let index = 0; index < PAID_STUDENT_COUNT; index += 1) {
        seedStudent(world, paid.trainerId, `student-${index}`, { activeOnPlan: true, lastWorkoutAt: new Date(INSIDE_GUARANTEE.getTime() - index * DAY_MS) });
      }

      await cancelWith(world.prisma);

      expect(activeStudentIds(world, paid.trainerId)).toEqual(['student-0', 'student-1', 'student-2'].slice(0, PLAN_LIMITS.FREE.studentCap));
    });

    it('should refund and end the plan now when its cancellation was already scheduled', async () => {
      seedPaid({ subscription: { cancelAtPeriodEnd: true } });

      await expect(cancelWith(world.prisma)).resolves.toEqual(REFUNDED_RESULT);
      expect(storedSubscription()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false, stripeSubscriptionId: null });
    });

    it('should void the waiting upgrade invoice and leave no pending change on the FREE row', async () => {
      const pendingInvoiceId = 'in_pending_upgrade';
      useIncludablePayments(stripe);
      seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: pendingInvoiceId } });
      stripe.state.invoices.set(pendingInvoiceId, { id: pendingInvoiceId, object: 'invoice', status: 'open' });

      await cancelWith(world.prisma);

      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingTier: null, stripePendingInvoiceId: null });
      expect(stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId)).toEqual([pendingInvoiceId]);
    });

    describe('when another request refunds the payment between the read and the claim', () => {
      let prisma;
      let rowBefore;

      beforeEach(() => {
        seedPaid();
        rowBefore = storedSubscription();
        let claimedByTheOther = false;
        prisma = wrapBillingPrisma(world.prisma, {
          overrides: {
            platformSubscriptionPayment: {
              updateMany: async (original, args) => {
                if (!claimedByTheOther) {
                  claimedByTheOther = true;
                  await world.prisma.platformSubscriptionPayment.updateMany({ where: { id: storedPayment().id, status: CONFIRMED }, data: { status: REFUNDED } });
                }
                return original(args);
              },
            },
          },
        });
      });

      it('should answer 409 resource.conflict', async () => {
        await expect(cancelWith(prisma)).rejects.toMatchObject(CHECKOUT_CONFLICT);
      });

      it('should ask Stripe for no second refund and cancel nothing', async () => {
        await cancelWith(prisma).catch(() => {});

        expect(stripe.refunds.create).not.toHaveBeenCalled();
        expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
      });

      it('should leave the subscription row to the request that won and the payment REFUNDED', async () => {
        await cancelWith(prisma).catch(() => {});

        expect(storedSubscription()).toEqual(rowBefore);
        expect(storedPayment().status).toBe(REFUNDED);
      });
    });

    describe('two cancel requests at the same time', () => {
      let outcomes;

      beforeEach(async () => {
        seedPaid();
        outcomes = await Promise.allSettled([cancelWith(world.prisma), cancelWith(world.prisma)]);
      });

      it('should ask Stripe for the refund exactly once', () => {
        expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
      });

      it('should answer the refund to one request and 409 to the other', () => {
        const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled').map((outcome) => outcome.value);
        const rejected = outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason.httpStatus);

        expect(fulfilled).toEqual([REFUNDED_RESULT]);
        expect(rejected).toEqual([CHECKOUT_CONFLICT.httpStatus]);
      });

      it('should end with the plan on FREE and the payment REFUNDED', () => {
        expect(storedSubscription()).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
        expect(storedPayment().status).toBe(REFUNDED);
      });
    });
  });

  describe('outside the guarantee', () => {
    it('should schedule the end of a paid tier that has no stored payment, refunding nothing', async () => {
      seedPaid();
      await world.prisma.platformSubscriptionPayment.deleteMany();

      await expect(cancelWith(world.prisma)).resolves.toEqual(SCHEDULED_RESULT);
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('should keep the paid tier and every student until the period ends', async () => {
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);
      seedPaid();
      for (let index = 0; index < PAID_STUDENT_COUNT; index += 1) seedStudent(world, paid.trainerId, `student-${index}`, { activeOnPlan: true });

      await cancelWith(world.prisma);

      expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(storedPayment().status).toBe(CONFIRMED);
      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(PAID_STUDENT_COUNT);
    });

    describe.each([
      ['the plan is moved to FREE', { tier: FREE, stripeSubscriptionId: null, cancelAtPeriodEnd: false }],
      ['the plan ends and a new checkout is opened', { tier: FREE, stripeSubscriptionId: null, stripeCheckoutSessionId: 'cs_newer', checkoutPendingSince: EIGHT_DAYS_AFTER_PAYING }],
    ])('when the row changes between the read and the write: %s', (_label, concurrentData) => {
      let prisma;

      beforeEach(() => {
        vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);
        seedPaid();
        prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, paid.trainerId, concurrentData));
      });

      it('should answer 409 resource.conflict', async () => {
        await expect(cancelWith(prisma)).rejects.toMatchObject({ httpStatus: 409, messageCode: 'resource.conflict' });
      });

      it('should not schedule a cancellation on the row the other writer left', async () => {
        await cancelWith(prisma).catch(() => {});

        expect(storedSubscription()).toMatchObject({ ...concurrentData, cancelAtPeriodEnd: false });
      });
    });
  });
});
