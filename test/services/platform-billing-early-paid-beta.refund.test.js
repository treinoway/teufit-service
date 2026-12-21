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
import { createCheckout } from '../../src/services/asaas-subscription-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_EXPIRY_AFTER_BETA,
  LIST_PRICES,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_ASAAS_CUSTOMER_ID,
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_EARLY_DAY,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  firstChargeOf,
  mostRecentlyActiveIds,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const REFUNDED_AT = new Date(PAID_EARLY_AT.getTime() + DAY_MS);
const DAY_AFTER_BETA_END = new Date(BETA_END.getTime() + DAY_MS);
const UNKNOWN_PAYMENT_ID = 'pay_early_beta_unknown';
const NEW_CHECKOUT_SUBSCRIPTION_ID = 'sub_early_beta_after_refund';
const RACING_CHECKOUT_SUBSCRIPTION_ID = 'sub_early_beta_racing';
const BOUGHT_PLAN_GONE = Object.freeze({
  pendingTier: null,
  pendingUpgradePaymentId: null,
  billingCycle: null,
  priceAmount: null,
  currentPeriodStart: null,
  currentPeriodEnd: null,
  cancelAtPeriodEnd: false,
  founderPricing: false,
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
});

describe('refund or chargeback of the first charge a BETA trainer paid early', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;
  let emailHandler;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = EARLY_PAYMENT_ID) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedConfirmedCharge = (dueDate = PAID_PERIOD_START, amount = FOUNDER_PRO_MONTHLY) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId: storedSubscription().id,
      asaasPaymentId: EARLY_PAYMENT_ID,
      amount,
      status: CONFIRMED,
      dueDate,
      paidAt: PAID_EARLY_AT,
      billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    });

  const seedEarlyPaidFounder = () => {
    seedPlan(betaRowPaidEarly());
    seedConfirmedCharge();
    seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
  };

  const revoke = (event, overrides = {}, prisma = world.prisma) =>
    handleWebhookEvent(
      prisma,
      { event, payment: firstChargeOf(trainerId, { status: REFUNDED, ...overrides }) },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  const runJobAt = (now) => {
    vi.setSystemTime(now);
    return runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(REFUNDED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    emailHandler = createBillingEmailHandler();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.updateCustomer.mockResolvedValue({});
    asaasClient.createSubscription.mockResolvedValue({ id: NEW_CHECKOUT_SUBSCRIPTION_ID });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(REVOKING_EVENTS)('%s of the early payment', (event) => {
    beforeEach(() => {
      seedEarlyPaidFounder();
    });

    it('should take the bought plan off the row', async () => {
      await revoke(event);

      expect(storedSubscription()).toMatchObject(BOUGHT_PLAN_GONE);
    });

    it('should keep the row on BETA and ACTIVE', async () => {
      await revoke(event);

      expect(storedSubscription()).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should keep the Asaas customer and leave the founder window untouched', async () => {
      await revoke(event);

      expect(storedSubscription()).toMatchObject({
        asaasCustomerId: EARLY_ASAAS_CUSTOMER_ID,
        founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
        asaasSubscriptionId: null,
      });
    });

    it('should delete the subscription at Asaas', async () => {
      await revoke(event);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
    });

    it('should still take the bought plan off the row when Asaas fails to delete the subscription', async () => {
      asaasClient.deleteSubscription.mockRejectedValue(Object.assign(new Error('asaas down'), { details: { asaasStatus: 500 } }));

      await revoke(event);

      expect(storedSubscription()).toMatchObject({ tier: BETA, ...BOUGHT_PLAN_GONE });
    });

    it('should pause no student', async () => {
      await revoke(event);

      expect(storedSubscription().pendingTier).toBeNull();
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should keep answering the BETA limits in getTrainerPlan', async () => {
      await revoke(event);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: BETA, status: ACTIVE, limits: PLAN_LIMITS.BETA });
      expect(plan.subscription.pendingTier).toBeNull();
    });

    it('should start no plan when the job runs at what would have been the period start', async () => {
      await revoke(event);

      const summary = await runJobAt(PAID_PERIOD_START);

      expect(summary.betaPlansStarted).toBe(0);
      expect(storedSubscription().tier).not.toBe(PRO);
    });

    it('should keep the row on BETA with every student while the beta lasts', async () => {
      await revoke(event);

      await runJobAt(new Date(BETA_END.getTime() - DAY_MS));

      expect(storedSubscription()).toMatchObject({ tier: BETA, ...BOUGHT_PLAN_GONE });
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should end the beta of the row like one that never checked out once BETA_END_DATE has passed', async () => {
      await revoke(event);

      const summary = await runJobAt(DAY_AFTER_BETA_END);

      expect(summary.betaEnded).toBe(1);
      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PLAN_LIMITS.FREE.studentCap));
    });

    it('should let the trainer check out again', async () => {
      await revoke(event);

      const checkout = await createCheckout(world.prisma, ASAAS_CONFIG, httpClient, {
        trainerId,
        tier: PRO,
        billingType: ASAAS_BILLING_TYPES.PIX,
        billingCycle: ASAAS_CYCLES.MONTHLY,
      });

      expect(checkout).toMatchObject({ subscriptionId: NEW_CHECKOUT_SUBSCRIPTION_ID, amount: FOUNDER_PRO_MONTHLY });
      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: NEW_CHECKOUT_SUBSCRIPTION_ID, pendingTier: null });
    });
  });

  describe('payment row', () => {
    beforeEach(() => {
      seedEarlyPaidFounder();
    });

    it('should become REFUNDED on PAYMENT_REFUNDED and the bought plan should go with it', async () => {
      await revoke(PAYMENT_REFUNDED);

      expect(storedPayment()).toMatchObject({ status: REFUNDED, paidAt: PAID_EARLY_AT });
      expect(storedSubscription().pendingTier).toBeNull();
    });
  });

  describe.each(REVOKING_EVENTS)('%s racing another write of the row', (event) => {
    it('should not clear a checkout that replaced the paid subscription after the webhook read the row', async () => {
      seedEarlyPaidFounder();
      const replacedByNewCheckout = {
        asaasSubscriptionId: RACING_CHECKOUT_SUBSCRIPTION_ID,
        checkoutPendingSince: REFUNDED_AT,
        pendingTier: null,
        priceAmount: FOUNDER_PRO_MONTHLY,
      };
      const prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, replacedByNewCheckout));

      await revoke(event, {}, prisma);

      expect(storedSubscription()).toMatchObject({ tier: BETA, billingCycle: ASAAS_CYCLES.MONTHLY, ...replacedByNewCheckout });
    });
  });

  describe('regression guards', () => {
    describe.each(REVOKING_EVENTS)('%s of the payment of the current period of a paid plan', (event) => {
      beforeEach(() => {
        seedPlan(
          betaRowPaidEarly({
            tier: PRO,
            pendingTier: null,
            priceAmount: LIST_PRICES.PRO.monthly,
            founderPricing: false,
            founderEligibleUntil: null,
            currentPeriodStart: new Date(`${PAID_EARLY_DAY}T00:00:00.000Z`),
            currentPeriodEnd: new Date('2027-01-05T00:00:00.000Z'),
          }),
        );
        seedConfirmedCharge(new Date(`${PAID_EARLY_DAY}T00:00:00.000Z`), LIST_PRICES.PRO.monthly);
        seedStudentsByRecency(world, trainerId, PLAN_LIMITS.PRO.studentCap);
      });

      it('should still move the plan to FREE and release the Asaas link', async () => {
        await revoke(event, { dueDate: PAID_EARLY_DAY });

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null, billingCycle: null, priceAmount: null });
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
      });

      it('should still enforce the FREE cap', async () => {
        await revoke(event, { dueDate: PAID_EARLY_DAY });

        expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PLAN_LIMITS.FREE.studentCap));
      });
    });

    describe.each(REVOKING_EVENTS)('%s of a payment the row does not know', (event) => {
      beforeEach(() => {
        seedEarlyPaidFounder();
      });

      it('should leave the early-paid row and its payment alone', async () => {
        const before = storedSubscription();

        await revoke(event, { id: UNKNOWN_PAYMENT_ID, subscription: undefined });

        expect(storedSubscription()).toEqual(before);
        expect(storedPayment()).toMatchObject({ status: CONFIRMED });
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });

      it('should pause no student', async () => {
        await revoke(event, { id: UNKNOWN_PAYMENT_ID, subscription: undefined });

        expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
      });
    });
  });
});
