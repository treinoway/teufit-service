import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ABANDONED_CHECKOUT_HOURS,
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PIX, CREDIT_CARD, BOLETO } = ASAAS_BILLING_TYPES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const TODAY = '2027-01-10';
const ASAAS_CUSTOMER_ID = 'cus_review_job_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review_job_1';
const PAYMENT_ID = 'pay_review_job_1';
const STUDENT_COUNT = 5;
const BOLETO_GRACE_DAYS_AFTER_DUE_DATE = 5;

// Builds a date `days` before NOW (fractions allowed).
function daysAgo(days) {
  return new Date(NOW.getTime() - days * DAY_MS);
}

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

const LINKED_TO_ASAAS = Object.freeze({
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  billingCycle: MONTHLY,
});

const ROWS_PAID_WHILE_THE_JOB_RUNS = [
  {
    step: 'trial end',
    subscription: {
      ...LINKED_TO_ASAAS,
      tier: DIAMOND,
      status: TRIALING,
      trialEndsAt: daysAgo(0.5),
      checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
      priceAmount: LIST_PRICES.PRO.monthly,
    },
    paidTier: PRO,
  },
  {
    step: 'past-due downgrade',
    subscription: {
      ...LINKED_TO_ASAAS,
      tier: PLATINUM,
      status: PAST_DUE,
      pastDueSince: daysAgo(PAST_DUE_GRACE_DAYS + 0.1),
      priceAmount: LIST_PRICES.PLATINUM.monthly,
      currentPeriodEnd: daysAgo(PAST_DUE_GRACE_DAYS + 0.1),
    },
    paidTier: PLATINUM,
  },
  {
    step: 'cancel at period end',
    subscription: {
      ...LINKED_TO_ASAAS,
      tier: PRO,
      status: ACTIVE,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: daysAgo(0.1),
      priceAmount: LIST_PRICES.PRO.monthly,
    },
    paidTier: PRO,
  },
];

describe('runPlatformBillingJob (review fixes)', () => {
  let world;
  let trainerId;
  let emailHandler;
  let httpClient;
  let logger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const subscriptionRow = () => world.row('platformSubscription', { trainerId });

  const runJobWith = (prisma) =>
    runPlatformBillingJob(prisma, { now: NOW, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    emailHandler = createBillingEmailHandler();
    httpClient = vi.fn();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_PAID_WHILE_THE_JOB_RUNS)('$step: payment confirmed between the read and the write of the job', ({ subscription, paidTier }) => {
    let prisma;

    const confirmPayment = () =>
      handleWebhookEvent(
        world.prisma,
        {
          event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
          payment: {
            id: PAYMENT_ID,
            subscription: ASAAS_SUBSCRIPTION_ID,
            customer: ASAAS_CUSTOMER_ID,
            value: LIST_PRICES[paidTier].monthly,
            dueDate: TODAY,
            billingType: PIX,
            externalReference: `tier:${paidTier}:trainer:${trainerId}`,
          },
        },
        logger,
      );

    beforeEach(() => {
      seedPlan(subscription);
      for (let index = 0; index < STUDENT_COUNT; index += 1) {
        seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: daysAgo(index + 1) });
      }
      let paid = false;
      prisma = wrapBillingPrisma(world.prisma, {
        overrides: {
          platformSubscription: {
            findMany: async (original, args) => {
              const rows = await original(args);
              if (!paid && rows.some((row) => row.trainerId === trainerId)) {
                paid = true;
                await confirmPayment();
              }
              return rows;
            },
          },
        },
      });
    });

    it('should keep the paid tier, active and linked to its Asaas subscription', async () => {
      await runJobWith(prisma);

      expect(subscriptionRow()).toMatchObject({
        tier: paidTier,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        checkoutPendingSince: null,
      });
    });

    it('should keep the period the payment opened', async () => {
      await runJobWith(prisma);

      expect(subscriptionRow().currentPeriodEnd?.getTime()).toBeGreaterThan(NOW.getTime());
      expect(Number(subscriptionRow().priceAmount)).toBeCloseTo(LIST_PRICES[paidTier].monthly, 2);
    });

    it('should not delete the Asaas subscription that was just paid', async () => {
      await runJobWith(prisma);

      expect(subscriptionRow().tier).toBe(paidTier);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should send no downgraded email', async () => {
      await runJobWith(prisma);

      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
    });

    it('should keep every student active', async () => {
      await runJobWith(prisma);

      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENT_COUNT);
    });
  });

  describe('abandoned checkout by billing type', () => {
    const seedPendingCheckout = ({ billingType, pendingSince, dueDate }) => {
      seedPlan({
        ...LINKED_TO_ASAAS,
        tier: FREE,
        checkoutPendingSince: pendingSince,
        priceAmount: LIST_PRICES.PRO.monthly,
      });
      world.insert('platformSubscriptionPayment', {
        subscriptionId: subscriptionRow().id,
        asaasPaymentId: PAYMENT_ID,
        amount: LIST_PRICES.PRO.monthly,
        billingType,
        status: ASAAS_PAYMENT_STATUSES.PENDING,
        dueDate,
        createdAt: pendingSince,
      });
      const asaasPayment = { id: PAYMENT_ID, billingType, status: ASAAS_PAYMENT_STATUSES.PENDING, dueDate: utcDay(dueDate) };
      asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType });
      asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [asaasPayment] });
      asaasClient.listPaymentsBySubscription.mockResolvedValue({ data: [asaasPayment] });
      asaasClient.getPayment.mockResolvedValue(asaasPayment);
    };

    const dueDateDaysFromToday = (days) => new Date(`${utcDay(new Date(NOW.getTime() + days * DAY_MS))}T00:00:00.000Z`);

    it('should keep a BOLETO checkout that is older than 24 hours but not yet due', async () => {
      seedPendingCheckout({
        billingType: BOLETO,
        pendingSince: new Date(NOW.getTime() - (ABANDONED_CHECKOUT_HOURS + 1) * HOUR_MS),
        dueDate: dueDateDaysFromToday(2),
      });

      await runJobWith(world.prisma);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(subscriptionRow().asaasSubscriptionId).toBe(ASAAS_SUBSCRIPTION_ID);
    });

    it('should keep a BOLETO checkout for the 5 days after its due date', async () => {
      seedPendingCheckout({
        billingType: BOLETO,
        pendingSince: daysAgo(7),
        dueDate: dueDateDaysFromToday(-(BOLETO_GRACE_DAYS_AFTER_DUE_DATE - 1)),
      });

      await runJobWith(world.prisma);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(subscriptionRow()).toMatchObject({ asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, checkoutPendingSince: daysAgo(7) });
    });

    it('should delete a BOLETO checkout once its due date is more than 5 days behind', async () => {
      seedPendingCheckout({
        billingType: BOLETO,
        pendingSince: daysAgo(9),
        dueDate: dueDateDaysFromToday(-(BOLETO_GRACE_DAYS_AFTER_DUE_DATE + 1)),
      });

      await runJobWith(world.prisma);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      expect(subscriptionRow()).toMatchObject({ asaasSubscriptionId: null, checkoutPendingSince: null });
    });

    it.each([PIX, CREDIT_CARD])('should still delete a %s checkout after 24 hours', async (billingType) => {
      seedPendingCheckout({
        billingType,
        pendingSince: new Date(NOW.getTime() - (ABANDONED_CHECKOUT_HOURS + 1) * HOUR_MS),
        dueDate: dueDateDaysFromToday(2),
      });

      await runJobWith(world.prisma);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      expect(subscriptionRow()).toMatchObject({ asaasSubscriptionId: null, checkoutPendingSince: null });
    });
  });
});
