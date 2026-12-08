import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { cancelAtPeriodEnd } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { addBillingCycle } from '../../src/helpers/platform-billing.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PAYMENT_CONFIRMED, PAYMENT_RECEIVED } = ASAAS_WEBHOOK_EVENTS;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const CANCELLED_AT = new Date('2027-04-20T15:00:00.000Z');
const PAID_AT = new Date('2027-04-29T15:00:00.000Z');
const NEXT_DUE_DATE = '2027-05-01';
const NEW_PERIOD_END = addBillingCycle(new Date(NEXT_DUE_DATE), MONTHLY);
const INSIDE_THE_PAID_CYCLE = new Date(PERIOD_END.getTime() + DAY_MS);
const AFTER_THE_PAID_CYCLE = new Date(NEW_PERIOD_END.getTime() + HOUR_MS);
const ASAAS_CUSTOMER_ID = 'cus_review3_cancel_paid_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review3_cancel_paid_1';
const GENERATED_PAYMENT_ID = 'pay_review3_generated_1';

describe('asaas-webhook-service + asaas-subscription-service + platform-billing-service: cancel, then a generated charge is paid (review round 3)', () => {
  let world;
  let trainerId;
  let httpClient;
  let emailHandler;
  let logger;

  const seedPaidPlan = () => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        pendingUpgradePaymentId: null,
      },
    }));
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const cancel = () => cancelAtPeriodEnd(world.prisma, ASAAS_CONFIG, httpClient, trainerId);

  const deliverPaidCharge = (event) =>
    handleWebhookEvent(
      world.prisma,
      {
        event,
        payment: {
          id: GENERATED_PAYMENT_ID,
          subscription: ASAAS_SUBSCRIPTION_ID,
          customer: ASAAS_CUSTOMER_ID,
          value: LIST_PRICES.PRO.monthly,
          dueDate: NEXT_DUE_DATE,
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: `tier:${PRO}:trainer:${trainerId}`,
        },
      },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  const runJobAt = (now) => {
    vi.setSystemTime(now);
    return runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(CANCELLED_AT);
    world = createBillingWorld();
    httpClient = vi.fn();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling();
    seedPaidPlan();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each([PAYMENT_CONFIRMED, PAYMENT_RECEIVED])('the trainer cancels and %s arrives for a charge Asaas had already generated', (event) => {
    beforeEach(async () => {
      await cancel();
      vi.setSystemTime(PAID_AT);
      await deliverPaidCharge(event);
    });

    it('should record the payment as CONFIRMED', () => {
      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: GENERATED_PAYMENT_ID })).toMatchObject({
        subscriptionId: storedSubscription().id,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        paidAt: PAID_AT,
      });
    });

    it('should extend the period by the cycle that was paid', () => {
      expect(storedSubscription().currentPeriodEnd).toEqual(NEW_PERIOD_END);
    });

    it('should keep the paid tier, ACTIVE, on the same Asaas subscription', () => {
      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should keep the cancellation scheduled', () => {
      expect(storedSubscription().cancelAtPeriodEnd).toBe(true);
    });

    it('should keep the plan while the paid cycle still runs', async () => {
      await runJobAt(INSIDE_THE_PAID_CYCLE);

      expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should be moved to FREE by the billing job once the paid cycle is over', async () => {
      await runJobAt(AFTER_THE_PAID_CYCLE);

      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null, cancelAtPeriodEnd: false });
    });

    it('should be counted by the job as a cancelled period that ended', async () => {
      const summary = await runJobAt(AFTER_THE_PAID_CYCLE);

      expect(summary).toMatchObject({ periodsEnded: 1 });
    });
  });

  describe('a renewal confirmed on a plan nobody cancelled (regression guard)', () => {
    beforeEach(async () => {
      vi.setSystemTime(PAID_AT);
      await deliverPaidCharge(PAYMENT_CONFIRMED);
    });

    it('should leave no cancellation scheduled', () => {
      expect(storedSubscription().cancelAtPeriodEnd).toBe(false);
    });

    it('should extend the period by the cycle that was paid', () => {
      expect(storedSubscription().currentPeriodEnd).toEqual(NEW_PERIOD_END);
    });

    it('should not be ended by the billing job after that cycle', async () => {
      await runJobAt(AFTER_THE_PAID_CYCLE);

      expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });
  });
});
