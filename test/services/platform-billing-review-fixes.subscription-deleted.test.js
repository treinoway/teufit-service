import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { cancelAtPeriodEnd, createCheckout } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ABANDONED_CHECKOUT_HOURS,
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  FOUNDER_GRACE_DAYS,
  FOUNDER_PRICES,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_deleted_1';
const OLD_SUBSCRIPTION_ID = 'sub_old_pending_1';
const NEW_SUBSCRIPTION_ID = 'sub_new_checkout_1';
const PAID_SUBSCRIPTION_ID = 'sub_paid_founder_1';
const STUDENTS_OVER_FREE_CAP = PLAN_LIMITS.FREE.studentCap + 2;
const HOURS_PENDING_WHEN_ABANDONED = ABANDONED_CHECKOUT_HOURS + 1;
const MOST_RECENT_STUDENTS = ['student-1', 'student-2', 'student-3'];

const PENDING_CHECKOUT = Object.freeze({
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: OLD_SUBSCRIPTION_ID,
  checkoutPendingSince: new Date(NOW.getTime() - HOURS_PENDING_WHEN_ABANDONED * HOUR_MS),
  billingCycle: MONTHLY,
  priceAmount: LIST_PRICES.PLATINUM.monthly,
  cpfCnpj: VALID_CPF,
});

const ROWS_WITH_A_PENDING_CHECKOUT = [
  [
    'a DIAMOND trial',
    { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS), ...PENDING_CHECKOUT },
  ],
  ['a PRO tier granted by an admin', { tier: PRO, status: ACTIVE, ...PENDING_CHECKOUT }],
];

describe('SUBSCRIPTION_DELETED with platform billing on (review fixes)', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;
  let emailHandler;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
    for (let index = 0; index < STUDENTS_OVER_FREE_CAP; index += 1) {
      seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS) });
    }
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const deliverDeletion = (asaasSubscriptionId) =>
    handleWebhookEvent(
      world.prisma,
      { event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_DELETED, subscription: { id: asaasSubscriptionId } },
      logger,
    );

  const flows = {
    'a new checkout replaces it': () =>
      createCheckout(world.prisma, ASAAS_CONFIG, httpClient, {
        trainerId,
        tier: PLATINUM,
        billingType: ASAAS_BILLING_TYPES.PIX,
        billingCycle: MONTHLY,
        cpfCnpj: VALID_CPF,
      }),
    'the trainer cancels it': () => cancelAtPeriodEnd(world.prisma, ASAAS_CONFIG, httpClient, trainerId),
    'the billing job drops it as abandoned': () =>
      runPlatformBillingJob(world.prisma, { now: NOW, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger }),
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    emailHandler = createBillingEmailHandler();
    enableBilling();
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: NEW_SUBSCRIPTION_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_WITH_A_PENDING_CHECKOUT)('%s with a checkout that was never paid', (_label, subscription) => {
    beforeEach(() => {
      seedPlan(subscription);
    });

    describe('when Asaas reports that checkout as deleted', () => {
      it('should keep the tier and the status', async () => {
        await deliverDeletion(OLD_SUBSCRIPTION_ID);

        expect(storedSubscription()).toMatchObject({ tier: subscription.tier, status: subscription.status });
      });

      it('should keep every student active', async () => {
        await deliverDeletion(OLD_SUBSCRIPTION_ID);

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
      });
    });

    describe.each(Object.keys(flows))('when %s and the deletion webhook races the Asaas DELETE', (flowName) => {
      let linkWhenAsaasWasCalled;

      beforeEach(() => {
        linkWhenAsaasWasCalled = [];
        asaasClient.deleteSubscription.mockImplementation(async (_httpClient, _config, asaasSubscriptionId) => {
          linkWhenAsaasWasCalled.push(storedSubscription().asaasSubscriptionId);
          await deliverDeletion(asaasSubscriptionId);
          return { deleted: true };
        });
      });

      it('should take the old Asaas id off the row before calling the Asaas DELETE', async () => {
        await flows[flowName]();

        expect(asaasClient.deleteSubscription).toHaveBeenCalledOnce();
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, OLD_SUBSCRIPTION_ID);
        expect(linkWhenAsaasWasCalled).toHaveLength(1);
        expect(linkWhenAsaasWasCalled[0]).not.toBe(OLD_SUBSCRIPTION_ID);
      });

      it('should keep the tier and the status', async () => {
        await flows[flowName]();

        expect(storedSubscription()).toMatchObject({ tier: subscription.tier, status: subscription.status });
      });

      it('should keep every student active', async () => {
        await flows[flowName]();

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
      });
    });
  });

  describe('a paid founder subscription that Asaas reports as deleted', () => {
    const seedPaidPlan = (overrides = {}) =>
      seedPlan({
        tier: PLATINUM,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: PAID_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: FOUNDER_PRICES.PLATINUM.monthly,
        founderPricing: true,
        currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY_MS),
        ...overrides,
      });

    it('should move the subscription to FREE and drop the Asaas link', async () => {
      seedPaidPlan();

      await deliverDeletion(PAID_SUBSCRIPTION_ID);

      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });

    it('should start the founder grace countdown from now', async () => {
      seedPaidPlan();

      await deliverDeletion(PAID_SUBSCRIPTION_ID);

      const graceEnd = new Date(NOW.getTime() + FOUNDER_GRACE_DAYS * DAY_MS);
      expect(storedSubscription().founderEligibleUntil).toEqual(graceEnd);
    });

    it('should enforce the FREE cap on the most recently active students', async () => {
      seedPaidPlan();

      await deliverDeletion(PAID_SUBSCRIPTION_ID);

      expect(activeStudentIds(world, trainerId)).toEqual(MOST_RECENT_STUDENTS);
    });

    it('should give no founder window to a subscription that never had the founder price', async () => {
      seedPaidPlan({ founderPricing: false, priceAmount: LIST_PRICES.PLATINUM.monthly });

      await deliverDeletion(PAID_SUBSCRIPTION_ID);

      expect(storedSubscription()).toMatchObject({ tier: FREE, founderEligibleUntil: null });
    });
  });
});
