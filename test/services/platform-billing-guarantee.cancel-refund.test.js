import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-guarantee-world.js')).createGuaranteeAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { cancelAtPeriodEnd } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { AppError } from '../../src/errors/app-error.js';
import {
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_EXPIRY_AFTER_BETA,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import { CHECKOUT_CONFLICT } from '../helpers/platform-billing-review4-world.js';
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
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  NEXT_CHARGE_ID,
  REFUND_FAILED,
  paidPlanRow,
  prismaLosingTheRefundClaim,
  refundedChargeOf,
  seedAiActions,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { CONFIRMED, REFUNDED, PENDING } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_REFUNDED } = ASAAS_WEBHOOK_EVENTS;
const REFUNDED_RESULT = Object.freeze({ cancelAtPeriodEnd: false, refunded: true });
const PAID_STUDENT_COUNT = 5;
const PENDING_UPGRADE_PAYMENT_ID = 'pay_guarantee_pending_upgrade';
const RESUBSCRIBED_SUBSCRIPTION_ID = 'sub_guarantee_resubscribed';
const CONFLICT_STATUS = 409;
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

// Builds the error the Asaas client throws when the refund endpoint answers an error status.
function asaasRefused() {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: 'Asaas API returned 400',
    details: { asaasStatus: 400, asaasBody: { errors: [{ code: 'invalid_action' }] } },
  });
}

describe('asaas-subscription-service: cancelAtPeriodEnd inside the 7-day guarantee refunds the first payment', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const storedSubscription = (from = world) => from.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = FIRST_PAYMENT_ID, from = world) => from.row('platformSubscriptionPayment', { asaasPaymentId });

  const cancelWith = (prisma) => cancelAtPeriodEnd(prisma, ASAAS_CONFIG, httpClient, trainerId);

  const cancel = () => cancelWith(world.prisma);

  const seedPaidTrainer = (into = world, subscription = paidPlanRow()) => {
    ({ trainerId } = seedTrainer(into, { subscription }));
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

  const deliverRefundWebhook = (payment, into = world) =>
    handleWebhookEvent(into.prisma, { event: PAYMENT_REFUNDED, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const snapshot = (from = world) => ({
    subscriptions: from.rows('platformSubscription'),
    payments: from.rows('platformSubscriptionPayment'),
    students: from.rows('trainerStudent'),
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: REFUNDED });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('a paid tier cancelled two days after its only payment', () => {
    beforeEach(() => {
      seedPaidTrainer();
    });

    it('should answer that the plan ended now and the payment was refunded', async () => {
      await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);
    });

    it('should ask Asaas to refund that payment exactly once', async () => {
      await cancel();

      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
      expect(asaasClient.refundPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, FIRST_PAYMENT_ID);
    });

    it('should store the payment as REFUNDED', async () => {
      await cancel();

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
    });

    it('should claim the payment row before asking Asaas for the refund', async () => {
      let statusWhenAsaasWasCalled = null;
      asaasClient.refundPayment.mockImplementation(async () => {
        statusWhenAsaasWasCalled = storedPayment().status;
        return { id: FIRST_PAYMENT_ID };
      });

      await cancel();

      expect(statusWhenAsaasWasCalled).toBe(REFUNDED);
    });

    it('should only take the plan away after Asaas accepted the refund', async () => {
      let rowWhenAsaasWasCalled = null;
      asaasClient.refundPayment.mockImplementation(async () => {
        rowWhenAsaasWasCalled = storedSubscription();
        return { id: FIRST_PAYMENT_ID };
      });

      await cancel();

      expect(rowWhenAsaasWasCalled).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should move the plan to FREE at once', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ ...MOVED_TO_FREE, asaasCustomerId: ASAAS_CUSTOMER_ID });
    });

    it('should not leave a cancellation scheduled', async () => {
      await cancel();

      expect(storedSubscription().cancelAtPeriodEnd).toBe(false);
    });

    it('should delete the subscription at Asaas instead of stopping it at the next cycle', async () => {
      await cancel();

      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      expect(asaasClient.cancelSubscriptionAtNextCycle).not.toHaveBeenCalled();
    });

    it('should keep active only the students the FREE plan allows, the ones who trained most recently', async () => {
      await cancel();

      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(FREE_STUDENT_CAP));
    });

    it('should answer the FREE limits in getTrainerPlan afterwards', async () => {
      await cancel();

      await expect(getTrainerPlan(world.prisma, trainerId)).resolves.toMatchObject({ tier: FREE, status: ACTIVE, limits: PLAN_LIMITS.FREE });
    });

    it('should leave the world exactly as a PAYMENT_REFUNDED webhook of that payment would', async () => {
      const webhookWorld = createBillingWorld();
      seedPaidTrainer(webhookWorld);
      await deliverRefundWebhook(refundedChargeOf(trainerId), webhookWorld);

      await cancel();

      expect(snapshot()).toEqual(snapshot(webhookWorld));
    });

    it('should refund with exactly 20 iArnold actions since the payment', async () => {
      seedAiActions(world, trainerId, GUARANTEE_MAX_AI_ACTIONS, INSIDE_GUARANTEE);

      await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);
    });

    it('should refund the paid charge when the next one was already generated and is unpaid', async () => {
      seedPayment(world, storedSubscription().id, { asaasPaymentId: NEXT_CHARGE_ID, status: PENDING, paidAt: null });

      await cancel();

      expect(asaasClient.refundPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, FIRST_PAYMENT_ID);
      expect(storedPayment(NEXT_CHARGE_ID)).toMatchObject({ status: PENDING });
    });
  });

  describe('a paid tier whose cancellation was already scheduled, cancelled again inside the guarantee', () => {
    beforeEach(async () => {
      seedPaidTrainer();
      await world.prisma.platformSubscription.update({ where: { trainerId }, data: { cancelAtPeriodEnd: true } });
    });

    it('should refund and end the plan now', async () => {
      await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);

      expect(storedSubscription()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false, asaasSubscriptionId: null });
    });
  });

  describe('a paid tier with an upgrade whose prorated charge is still unpaid', () => {
    beforeEach(() => {
      seedPaidTrainer(world, paidPlanRow({ pendingTier: PLATFORM_PLAN_TIERS.PLATINUM, pendingUpgradePaymentId: PENDING_UPGRADE_PAYMENT_ID }));
    });

    it('should delete the unpaid upgrade charge at Asaas, as the refund webhook does', async () => {
      await cancel();

      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_UPGRADE_PAYMENT_ID);
    });

    it('should leave no pending change on the FREE row', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });

  describe('a BETA trainer who paid the first charge early and cancels inside the guarantee', () => {
    beforeEach(() => {
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
      seedEarlyPaidFounder();
    });

    it('should answer that the bought plan ended now and the payment was refunded', async () => {
      await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);
    });

    it('should ask Asaas to refund the early payment exactly once', async () => {
      await cancel();

      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
      expect(asaasClient.refundPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_PAYMENT_ID);
    });

    it('should store the early payment as REFUNDED', async () => {
      await cancel();

      expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
    });

    it('should keep the row on BETA and ACTIVE', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should take the bought plan and the Asaas link off the row', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject(BOUGHT_PLAN_GONE);
    });

    it('should keep the Asaas customer and the founder window', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ asaasCustomerId: EARLY_ASAAS_CUSTOMER_ID, founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA });
    });

    it('should delete the subscription at Asaas instead of stopping it at the next cycle', async () => {
      await cancel();

      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
      expect(asaasClient.cancelSubscriptionAtNextCycle).not.toHaveBeenCalled();
    });

    it('should pause no student', async () => {
      await cancel();

      expect(storedPayment(EARLY_PAYMENT_ID).status).toBe(REFUNDED);
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should leave the world exactly as a PAYMENT_REFUNDED webhook of that payment would', async () => {
      const webhookWorld = createBillingWorld();
      seedEarlyPaidFounder(webhookWorld);
      await deliverRefundWebhook(firstChargeOf(trainerId, { status: REFUNDED }), webhookWorld);

      await cancel();

      expect(snapshot()).toEqual(snapshot(webhookWorld));
    });
  });

  describe('the payment is refunded by someone else between the read and the claim', () => {
    let prisma;
    let subscriptionBefore;

    beforeEach(() => {
      seedPaidTrainer();
      subscriptionBefore = storedSubscription();
      prisma = prismaLosingTheRefundClaim(world, FIRST_PAYMENT_ID);
    });

    it('should answer 409 PLATFORM_PLAN_CHECKOUT_CONFLICT', async () => {
      await expect(cancelWith(prisma)).rejects.toMatchObject(CHECKOUT_CONFLICT);
    });

    it('should not ask Asaas for a second refund', async () => {
      await cancelWith(prisma).catch(() => {});

      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });

    it('should leave the subscription row and the Asaas subscription to the request that won', async () => {
      await cancelWith(prisma).catch(() => {});

      expect(storedSubscription()).toEqual(subscriptionBefore);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(asaasClient.cancelSubscriptionAtNextCycle).not.toHaveBeenCalled();
    });

    it('should keep the payment REFUNDED', async () => {
      await cancelWith(prisma).catch(() => {});

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
    });
  });

  describe('two cancel requests at the same time', () => {
    let outcomes;

    beforeEach(async () => {
      seedPaidTrainer();
      outcomes = await Promise.allSettled([cancel(), cancel()]);
    });

    it('should ask Asaas for the refund exactly once', () => {
      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
    });

    it('should answer the refund to one request and 409 to the other', () => {
      const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
      const rejected = outcomes.filter((outcome) => outcome.status === 'rejected');

      expect(fulfilled.map((outcome) => outcome.value)).toEqual([REFUNDED_RESULT]);
      expect(rejected.map((outcome) => outcome.reason.httpStatus)).toEqual([CONFLICT_STATUS]);
    });

    it('should end with the plan on FREE and the payment REFUNDED', () => {
      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
      expect(storedPayment()).toMatchObject({ status: REFUNDED });
    });
  });

  describe('Asaas refuses the refund', () => {
    let subscriptionBefore;
    let studentsBefore;

    beforeEach(() => {
      seedPaidTrainer();
      subscriptionBefore = storedSubscription();
      studentsBefore = activeStudentIds(world, trainerId);
      asaasClient.refundPayment.mockRejectedValue(asaasRefused());
    });

    it('should fail with 502 PLATFORM_PLAN_REFUND_FAILED', async () => {
      await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);
    });

    it('should fail with an AppError', async () => {
      await expect(cancel()).rejects.toBeInstanceOf(AppError);
    });

    it('should put the payment row back to CONFIRMED', async () => {
      await cancel().catch(() => {});

      expect(storedPayment()).toMatchObject({ status: CONFIRMED });
    });

    it('should leave the subscription row untouched', async () => {
      await cancel().catch(() => {});

      expect(storedSubscription()).toEqual(subscriptionBefore);
    });

    it('should neither delete nor stop the subscription at Asaas', async () => {
      await cancel().catch(() => {});

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(asaasClient.cancelSubscriptionAtNextCycle).not.toHaveBeenCalled();
    });

    it('should pause no student', async () => {
      await cancel().catch(() => {});

      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
      expect(activeStudentIds(world, trainerId)).toEqual(studentsBefore);
    });

    it('should refund on a later attempt once Asaas accepts it', async () => {
      await cancel().catch(() => {});
      asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID });

      await expect(cancel()).resolves.toEqual(REFUNDED_RESULT);

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });
  });

  describe('Asaas refuses the refund of a BETA trainer who paid early', () => {
    let subscriptionBefore;

    beforeEach(() => {
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
      seedEarlyPaidFounder();
      subscriptionBefore = storedSubscription();
      asaasClient.refundPayment.mockRejectedValue(asaasRefused());
    });

    it('should fail with 502 PLATFORM_PLAN_REFUND_FAILED and keep the bought plan waiting', async () => {
      await expect(cancel()).rejects.toMatchObject(REFUND_FAILED);

      expect(storedSubscription()).toEqual(subscriptionBefore);
      expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
    });
  });

  describe('the PAYMENT_REFUNDED webhook that Asaas sends after the refund', () => {
    beforeEach(() => {
      seedPaidTrainer();
    });

    it('should change nothing after the cancel already refunded and ended the plan', async () => {
      await cancel();
      const afterCancel = snapshot();

      await deliverRefundWebhook(refundedChargeOf(trainerId));

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
      expect(snapshot()).toEqual(afterCancel);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
    });

    it('should not take away a plan the trainer bought again before the webhook arrived', async () => {
      await cancel();
      await world.prisma.platformSubscription.update({
        where: { trainerId },
        data: paidPlanRow({ asaasSubscriptionId: RESUBSCRIBED_SUBSCRIPTION_ID }),
      });

      await deliverRefundWebhook(refundedChargeOf(trainerId));

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
      expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: RESUBSCRIBED_SUBSCRIPTION_ID });
    });

    it('should leave a paid plan alone when its payment row is already REFUNDED (regression guard)', async () => {
      await world.prisma.platformSubscriptionPayment.updateMany({ where: { asaasPaymentId: FIRST_PAYMENT_ID }, data: { status: REFUNDED } });
      const before = snapshot();

      await deliverRefundWebhook(refundedChargeOf(trainerId));

      expect(snapshot()).toEqual(before);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });
});
