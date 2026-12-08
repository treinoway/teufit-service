import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-guarantee-world.js')).createGuaranteeAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import * as platformPlanConstants from '../../src/constants/platform-plan.js';
import { cancelAtPeriodEnd } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { AppError } from '../../src/errors/app-error.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import { MOVED_TO_FREE } from '../helpers/platform-billing-review3-world.js';
import {
  EARLY_ASAAS_CUSTOMER_ID,
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  firstChargeOf,
  mostRecentlyActiveIds,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';
import {
  ASAAS_CUSTOMER_ID,
  ASAAS_SUBSCRIPTION_ID,
  FIRST_PAYMENT_ID,
  FREE_STUDENT_CAP,
  INSIDE_GUARANTEE,
  REFUND_FAILED,
  paidPlanRow,
  refundedChargeOf,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';

const { ASAAS_PAYMENT_STATUSES, ASAAS_WEBHOOK_EVENTS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } = platformPlanConstants;
const { BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;

const REFUNDED_RESULT = Object.freeze({ cancelAtPeriodEnd: false, refunded: true });
const PAID_STUDENT_COUNT = 5;
const REFUND_UNVERIFIED_EVENT = 'platform_billing.refund_unverified';

// Asaas payment statuses (GET /payments/{id}) under which the money already left or is leaving: the plan must go.
const MONEY_GONE_STATUSES = ['REFUNDED', 'REFUND_REQUESTED', 'REFUND_IN_PROGRESS', 'CHARGEBACK_REQUESTED', 'CHARGEBACK_DISPUTE'];
// Asaas payment statuses under which the payment is still paid and kept: the claim is rolled back. AWAITING_CHARGEBACK_REVERSAL means the merchant won the dispute and the money is coming back.
const STILL_PAID_STATUSES = ['CONFIRMED', 'RECEIVED', 'AWAITING_CHARGEBACK_REVERSAL'];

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

// Builds the error the Asaas client throws when the request timed out or the connection dropped (Asaas may have processed it).
function asaasUnreachable() {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: 'Failed to reach Asaas API',
    details: { cause: 'This operation was aborted' },
  });
}

// Builds the error the Asaas client throws when Asaas answers 400 (e.g. the payment was refunded from the dashboard meanwhile).
function asaasRefused() {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: 'Asaas API returned 400',
    details: { asaasStatus: 400, asaasBody: { errors: [{ code: 'invalid_action' }] } },
  });
}

const REFUND_CALL_FAILURES = [
  ['the refund call timed out after Asaas processed it', asaasUnreachable],
  ['Asaas answered 400 because the payment was refunded or charged back from the dashboard', asaasRefused],
];

describe('asaas-subscription-service: a guarantee refund whose Asaas call failed is checked against the payment at Asaas', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const storedSubscription = (from = world) => from.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = FIRST_PAYMENT_ID, from = world) => from.row('platformSubscriptionPayment', { asaasPaymentId });

  const cancel = () => cancelAtPeriodEnd(world.prisma, ASAAS_CONFIG, httpClient, trainerId, logger);

  const seedPaidTrainer = (into = world) => {
    ({ trainerId } = seedTrainer(into, { subscription: paidPlanRow() }));
    seedPayment(into, storedSubscription(into).id);
    seedStudentsByRecency(into, trainerId, PAID_STUDENT_COUNT, INSIDE_GUARANTEE);
  };

  const seedEarlyPaidFounder = (into = world) => {
    ({ trainerId } = seedTrainer(into, { subscription: betaRowPaidEarly() }));
    seedPayment(into, storedSubscription(into).id, {
      asaasPaymentId: EARLY_PAYMENT_ID,
      amount: FOUNDER_PRO_MONTHLY,
      dueDate: PAID_PERIOD_START,
      paidAt: PAID_EARLY_AT,
    });
    seedStudentsByRecency(into, trainerId, FOUNDER_STUDENT_COUNT, INSIDE_GUARANTEE);
  };

  const deliverWebhook = (event, payment, into = world) =>
    handleWebhookEvent(into.prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const snapshot = (from = world) => ({
    subscriptions: from.rows('platformSubscription'),
    payments: from.rows('platformSubscriptionPayment'),
    students: from.rows('trainerStudent'),
  });

  const unverifiedLogCalls = () => logger.error.mock.calls.filter(([context]) => context?.event === REFUND_UNVERIFIED_EVENT);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('the log event constant', () => {
    it('should name the unverified refund event platform_billing.refund_unverified', () => {
      expect(platformPlanConstants.PLATFORM_BILLING_LOG_EVENTS.REFUND_UNVERIFIED).toBe(REFUND_UNVERIFIED_EVENT);
    });
  });

  describe('the money-gone status constant', () => {
    it('should hold exactly the Asaas statuses under which the money left or is leaving', () => {
      expect([...platformPlanConstants.ASAAS_MONEY_GONE_STATUSES].sort()).toEqual([...MONEY_GONE_STATUSES].sort());
    });

    it('should not count AWAITING_CHARGEBACK_REVERSAL (a won dispute) as money gone', () => {
      expect(platformPlanConstants.ASAAS_MONEY_GONE_STATUSES).not.toContain('AWAITING_CHARGEBACK_REVERSAL');
    });
  });

  describe.each(REFUND_CALL_FAILURES)('a paid tier: %s', (_label, failure) => {
    beforeEach(() => {
      seedPaidTrainer();
      asaasClient.refundPayment.mockRejectedValue(failure());
    });

    it('should read the payment back from Asaas once', async () => {
      asaasClient.getPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: REFUNDED });

      await cancel().catch(() => {});

      expect(asaasClient.getPayment).toHaveBeenCalledTimes(1);
      expect(asaasClient.getPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, FIRST_PAYMENT_ID);
    });

    describe.each(MONEY_GONE_STATUSES)('Asaas reports the payment %s', (asaasStatus) => {
      beforeEach(() => {
        asaasClient.getPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: asaasStatus });
      });

      it('should answer that the plan ended now and the payment was refunded', async () => {
        await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);
      });

      it('should keep the payment row REFUNDED', async () => {
        await cancel().catch(() => {});

        expect(storedPayment()).toMatchObject({ status: REFUNDED });
      });

      it('should move the plan to FREE, as the successful refund does', async () => {
        await cancel().catch(() => {});

        expect(storedSubscription()).toMatchObject({ ...MOVED_TO_FREE, asaasCustomerId: ASAAS_CUSTOMER_ID });
      });

      it('should delete the Asaas subscription exactly once', async () => {
        await cancel().catch(() => {});

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      });

      it('should keep active only the students the FREE plan allows', async () => {
        await cancel().catch(() => {});

        expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(FREE_STUDENT_CAP));
      });

      it('should not log the refund as unverified', async () => {
        await cancel().catch(() => {});

        expect(storedSubscription()).toMatchObject(MOVED_TO_FREE);
        expect(unverifiedLogCalls()).toHaveLength(0);
      });
    });

    describe.each(STILL_PAID_STATUSES)('Asaas reports the payment still %s', (asaasStatus) => {
      let subscriptionBefore;

      beforeEach(() => {
        subscriptionBefore = storedSubscription();
        asaasClient.getPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: asaasStatus });
      });

      it('should fail with 502 PLATFORM_PLAN_REFUND_FAILED', async () => {
        await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);
      });

      it('should put the payment row back to CONFIRMED and leave the plan untouched', async () => {
        await cancel().catch(() => {});

        expect(storedPayment()).toMatchObject({ status: CONFIRMED });
        expect(storedSubscription()).toEqual(subscriptionBefore);
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });
    });

    describe('Asaas cannot tell the payment status either', () => {
      let subscriptionBefore;

      beforeEach(() => {
        subscriptionBefore = storedSubscription();
        asaasClient.getPayment.mockRejectedValue(asaasUnreachable());
      });

      it('should fail with 502 PLATFORM_PLAN_REFUND_FAILED', async () => {
        await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);
      });

      it('should put the payment row back to CONFIRMED and leave the plan untouched', async () => {
        await cancel().catch(() => {});

        expect(storedPayment()).toMatchObject({ status: CONFIRMED });
        expect(storedSubscription()).toEqual(subscriptionBefore);
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });

      it('should log an error with the refund_unverified event and the payment id, for a check at Asaas by hand', async () => {
        await cancel().catch(() => {});

        expect(unverifiedLogCalls()).toHaveLength(1);
        expect(unverifiedLogCalls()[0][0]).toMatchObject({ event: REFUND_UNVERIFIED_EVENT, paymentId: FIRST_PAYMENT_ID });
      });
    });

    describe('Asaas answers nothing for the payment', () => {
      it('should roll back and fail with 502 PLATFORM_PLAN_REFUND_FAILED', async () => {
        asaasClient.getPayment.mockResolvedValue(undefined);

        await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);

        expect(storedPayment()).toMatchObject({ status: CONFIRMED });
      });
    });
  });

  describe.each(REFUND_CALL_FAILURES)('a BETA trainer who paid early: %s', (_label, failure) => {
    beforeEach(() => {
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
      seedEarlyPaidFounder();
      asaasClient.refundPayment.mockRejectedValue(failure());
    });

    describe.each(MONEY_GONE_STATUSES)('Asaas reports the payment %s', (asaasStatus) => {
      beforeEach(() => {
        asaasClient.getPayment.mockResolvedValue({ id: EARLY_PAYMENT_ID, status: asaasStatus });
      });

      it('should answer that the bought plan ended now and the payment was refunded', async () => {
        await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);

        expect(asaasClient.getPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_PAYMENT_ID);
      });

      it('should keep the early payment REFUNDED', async () => {
        await cancel().catch(() => {});

        expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
      });

      it('should keep the row on BETA without the bought plan and its Asaas link', async () => {
        await cancel().catch(() => {});

        expect(storedSubscription()).toMatchObject({ tier: BETA, status: ACTIVE, asaasCustomerId: EARLY_ASAAS_CUSTOMER_ID, ...BOUGHT_PLAN_GONE });
      });

      it('should delete the early Asaas subscription exactly once and pause no student', async () => {
        await cancel().catch(() => {});

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
        expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
      });
    });

    describe('Asaas reports the payment still CONFIRMED', () => {
      it('should fail with 502 PLATFORM_PLAN_REFUND_FAILED and keep the bought plan waiting', async () => {
        const subscriptionBefore = storedSubscription();
        asaasClient.getPayment.mockResolvedValue({ id: EARLY_PAYMENT_ID, status: CONFIRMED });

        await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);

        expect(storedSubscription()).toEqual(subscriptionBefore);
        expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
      });
    });

    describe('Asaas cannot tell the payment status either', () => {
      it('should roll back, fail with 502 and log refund_unverified with the early payment id', async () => {
        asaasClient.getPayment.mockRejectedValue(asaasUnreachable());

        await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);

        expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
        expect(unverifiedLogCalls()).toHaveLength(1);
        expect(unverifiedLogCalls()[0][0]).toMatchObject({ event: REFUND_UNVERIFIED_EVENT, paymentId: EARLY_PAYMENT_ID });
      });
    });
  });

  const WEBHOOKS_DURING_THE_CLAIM = [
    [PAYMENT_REFUNDED, 'REFUNDED'],
    [PAYMENT_CHARGEBACK_REQUESTED, 'CHARGEBACK_REQUESTED'],
  ];

  describe.each(WEBHOOKS_DURING_THE_CLAIM)('%s delivered while the refund call is in flight, then the call fails', (event, asaasStatus) => {
    describe('a paid tier', () => {
      let successWorld;

      beforeEach(async () => {
        successWorld = createBillingWorld();
        seedPaidTrainer(successWorld);
        asaasClient.refundPayment.mockResolvedValueOnce({ id: FIRST_PAYMENT_ID, status: REFUNDED });
        await cancelAtPeriodEnd(successWorld.prisma, ASAAS_CONFIG, httpClient, trainerId, logger);
        vi.clearAllMocks();
        asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });

        seedPaidTrainer();
        asaasClient.getPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: asaasStatus });
        asaasClient.refundPayment.mockImplementation(async () => {
          await deliverWebhook(event, refundedChargeOf(trainerId, { status: asaasStatus }));
          throw asaasUnreachable();
        });
      });

      it('should answer the refund', async () => {
        await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);
      });

      it('should end exactly as a refund Asaas accepted at once', async () => {
        await cancel().catch(() => {});

        expect(snapshot()).toEqual(snapshot(successWorld));
      });

      it('should remove the plan once: one Asaas subscription delete and the FREE cap applied', async () => {
        await cancel().catch(() => {});

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(storedPayment()).toMatchObject({ status: REFUNDED });
        expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(FREE_STUDENT_CAP));
      });
    });

    describe('a BETA trainer who paid early', () => {
      beforeEach(() => {
        vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
        seedEarlyPaidFounder();
        asaasClient.getPayment.mockResolvedValue({ id: EARLY_PAYMENT_ID, status: asaasStatus });
        asaasClient.refundPayment.mockImplementation(async () => {
          await deliverWebhook(event, firstChargeOf(trainerId, { status: asaasStatus }));
          throw asaasUnreachable();
        });
      });

      it('should answer the refund and leave BETA without the bought plan', async () => {
        await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);

        expect(storedSubscription()).toMatchObject({ tier: BETA, ...BOUGHT_PLAN_GONE });
        expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
      });

      it('should delete the early Asaas subscription exactly once and pause no student', async () => {
        await cancel().catch(() => {});

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
      });
    });
  });
});
