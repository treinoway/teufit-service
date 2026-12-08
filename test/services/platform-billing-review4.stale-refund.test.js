import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { writeSubscription } from '../helpers/platform-billing-review3-world.js';
import { createSpyPrisma } from '../helpers/platform-billing-review4-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  firstChargeOf,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const REFUNDED_AT = new Date(PAID_EARLY_AT.getTime() + DAY_MS);
const REFUND_DAY = '2026-12-06';
const PERIOD_START_TODAY = new Date(`${REFUND_DAY}T00:00:00.000Z`);
const PERIOD_END_NEXT_MONTH = new Date('2027-01-06T00:00:00.000Z');
const OLD_SUBSCRIPTION_ID = 'sub_review4_stale_old';
const OLD_PAYMENT_ID = 'pay_review4_stale_old';
const CURRENT_SUBSCRIPTION_ID = EARLY_ASAAS_SUBSCRIPTION_ID;
const CURRENT_PAYMENT_ID = EARLY_PAYMENT_ID;
const PRO_STUDENT_COUNT = PLAN_LIMITS.PRO.studentCap;

describe('asaas-webhook-service: refund or chargeback of a payment of an older Asaas subscription (review round 4)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedConfirmedCharge = (asaasPaymentId, dueDate, amount = FOUNDER_PRO_MONTHLY) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId: storedSubscription().id,
      asaasPaymentId,
      amount,
      status: CONFIRMED,
      dueDate,
      paidAt: PAID_EARLY_AT,
      billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    });

  const paidTierRow = () =>
    betaRowPaidEarly({
      tier: PRO,
      pendingTier: null,
      priceAmount: LIST_PRICES.PRO.monthly,
      founderPricing: false,
      founderEligibleUntil: null,
      currentPeriodStart: PERIOD_START_TODAY,
      currentPeriodEnd: PERIOD_END_NEXT_MONTH,
    });

  const deliver = (event, payment) =>
    handleWebhookEvent(
      world.prisma,
      { event, payment: firstChargeOf(trainerId, { status: REFUNDED, ...payment }) },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  const revokeOldPayment = (event, payment = {}) =>
    deliver(event, { id: OLD_PAYMENT_ID, subscription: OLD_SUBSCRIPTION_ID, ...payment });

  const revokeCurrentPayment = (event, payment = {}) =>
    deliver(event, { id: CURRENT_PAYMENT_ID, subscription: CURRENT_SUBSCRIPTION_ID, ...payment });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(REFUNDED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(REVOKING_EVENTS)('%s of the old payment while a BETA row holds a newer early-paid subscription', (event) => {
    beforeEach(() => {
      seedPlan(betaRowPaidEarly({ asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID }));
      seedConfirmedCharge(OLD_PAYMENT_ID, PAID_PERIOD_START);
      seedConfirmedCharge(CURRENT_PAYMENT_ID, PAID_PERIOD_START);
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
    });

    it('should still acknowledge the event', async () => {
      await expect(revokeOldPayment(event)).resolves.toBe(true);
    });

    it('should keep the plan bought on the newer subscription', async () => {
      await revokeOldPayment(event);

      expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID, pendingTier: PRO });
    });

    it('should leave the row exactly as it was', async () => {
      const before = storedSubscription();

      await revokeOldPayment(event);

      expect(storedSubscription()).toEqual(before);
    });

    it('should not delete the newer subscription at Asaas', async () => {
      await revokeOldPayment(event);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, CURRENT_SUBSCRIPTION_ID);
    });

    it('should leave the payment of the newer subscription CONFIRMED', async () => {
      await revokeOldPayment(event);

      expect(storedPayment(CURRENT_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
    });
  });

  describe.each(REVOKING_EVENTS)('%s of the old payment while a paid tier runs on a newer subscription', (event) => {
    beforeEach(() => {
      seedPlan(paidTierRow());
      seedConfirmedCharge(OLD_PAYMENT_ID, PERIOD_START_TODAY, LIST_PRICES.PRO.monthly);
      seedConfirmedCharge(CURRENT_PAYMENT_ID, PERIOD_START_TODAY, LIST_PRICES.PRO.monthly);
      seedStudentsByRecency(world, trainerId, PRO_STUDENT_COUNT);
    });

    it('should keep the paid tier and its Asaas subscription', async () => {
      await revokeOldPayment(event, { dueDate: REFUND_DAY });

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        status: ACTIVE,
        asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID,
        priceAmount: LIST_PRICES.PRO.monthly,
      });
    });

    it('should leave the row exactly as it was', async () => {
      const before = storedSubscription();

      await revokeOldPayment(event, { dueDate: REFUND_DAY });

      expect(storedSubscription()).toEqual(before);
    });

    it('should not delete the newer subscription at Asaas', async () => {
      await revokeOldPayment(event, { dueDate: REFUND_DAY });

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, CURRENT_SUBSCRIPTION_ID);
    });

    it('should pause no student', async () => {
      await revokeOldPayment(event, { dueDate: REFUND_DAY });

      expect(activeStudentIds(world, trainerId)).toHaveLength(PRO_STUDENT_COUNT);
    });
  });

  describe('PAYMENT_REFUNDED of the old payment', () => {
    it('should still mark the payment row REFUNDED', async () => {
      seedPlan(betaRowPaidEarly({ asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID }));
      seedConfirmedCharge(OLD_PAYMENT_ID, PAID_PERIOD_START);

      await revokeOldPayment(PAYMENT_REFUNDED);

      expect(storedPayment(OLD_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
    });
  });

  describe('PAYMENT_REFUNDED delivered again after the trainer paid a new subscription early', () => {
    beforeEach(async () => {
      seedPlan(betaRowPaidEarly({ asaasSubscriptionId: OLD_SUBSCRIPTION_ID }));
      seedConfirmedCharge(OLD_PAYMENT_ID, PAID_PERIOD_START);
      await revokeOldPayment(PAYMENT_REFUNDED);
      await writeSubscription(world, trainerId, betaRowPaidEarly({ asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID }));
      seedConfirmedCharge(CURRENT_PAYMENT_ID, PAID_PERIOD_START);
      asaasClient.deleteSubscription.mockClear();
    });

    it('should start from a refunded old payment and a newer early-paid plan (setup check)', () => {
      expect(storedPayment(OLD_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
      expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID, pendingTier: PRO });
    });

    it('should keep the newer plan when the same event arrives again', async () => {
      const before = storedSubscription();

      await revokeOldPayment(PAYMENT_REFUNDED);

      expect(storedSubscription()).toEqual(before);
    });

    it('should not delete the newer subscription at Asaas', async () => {
      await revokeOldPayment(PAYMENT_REFUNDED);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should not revoke again for a payment row already REFUNDED even when the payload names no subscription', async () => {
      const before = storedSubscription();

      await revokeOldPayment(PAYMENT_REFUNDED, { subscription: undefined });

      expect(storedSubscription()).toEqual(before);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });

  describe('regression guards: the payment of the subscription the row holds', () => {
    describe.each(REVOKING_EVENTS)('%s on a BETA row that paid early', (event) => {
      beforeEach(() => {
        seedPlan(betaRowPaidEarly({ asaasSubscriptionId: CURRENT_SUBSCRIPTION_ID }));
        seedConfirmedCharge(OLD_PAYMENT_ID, PAID_PERIOD_START);
        seedConfirmedCharge(CURRENT_PAYMENT_ID, PAID_PERIOD_START);
      });

      it('should still take the bought plan off the row and keep BETA', async () => {
        await revokeCurrentPayment(event);

        expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: null, pendingTier: null, priceAmount: null });
      });

      it('should still delete that subscription at Asaas', async () => {
        await revokeCurrentPayment(event);

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, CURRENT_SUBSCRIPTION_ID);
      });
    });

    describe.each(REVOKING_EVENTS)('%s on a paid tier', (event) => {
      beforeEach(() => {
        seedPlan(paidTierRow());
        seedConfirmedCharge(OLD_PAYMENT_ID, PERIOD_START_TODAY, LIST_PRICES.PRO.monthly);
        seedConfirmedCharge(CURRENT_PAYMENT_ID, PERIOD_START_TODAY, LIST_PRICES.PRO.monthly);
        seedStudentsByRecency(world, trainerId, PRO_STUDENT_COUNT);
      });

      it('should still move the plan to FREE and release the Asaas link', async () => {
        await revokeCurrentPayment(event, { dueDate: REFUND_DAY });

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null, priceAmount: null });
      });

      it('should still delete that subscription at Asaas', async () => {
        await revokeCurrentPayment(event, { dueDate: REFUND_DAY });

        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, CURRENT_SUBSCRIPTION_ID);
      });

      it('should still enforce the FREE cap', async () => {
        await revokeCurrentPayment(event, { dueDate: REFUND_DAY });

        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      });
    });
  });

  describe('with platform billing off', () => {
    let prisma;

    const deliverOff = (event) =>
      handleWebhookEvent(
        prisma,
        { event, payment: firstChargeOf('trainer-a', { id: OLD_PAYMENT_ID, subscription: OLD_SUBSCRIPTION_ID, status: REFUNDED }) },
        logger,
        { config: ASAAS_CONFIG, httpClient },
      );

    beforeEach(() => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      prisma = createSpyPrisma({
        subscription: { id: 'platsub-a', trainerId: 'trainer-a', ...paidTierRow() },
        payment: { id: 'payment-row-1', subscriptionId: 'platsub-a', asaasPaymentId: OLD_PAYMENT_ID, status: CONFIRMED },
      });
    });

    it('should only mark the payment row REFUNDED on PAYMENT_REFUNDED, as today', async () => {
      await expect(deliverOff(PAYMENT_REFUNDED)).resolves.toBe(true);

      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledWith({
        where: { asaasPaymentId: OLD_PAYMENT_ID },
        data: { status: REFUNDED },
      });
    });

    it('should neither read nor write the subscription on PAYMENT_REFUNDED', async () => {
      await deliverOff(PAYMENT_REFUNDED);

      expect(prisma.platformSubscription.findFirst).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.findUnique).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
      expect(prisma.platformSubscriptionPayment.findUnique).not.toHaveBeenCalled();
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should keep treating PAYMENT_CHARGEBACK_REQUESTED as unrecognized and touch nothing', async () => {
      await expect(deliverOff(PAYMENT_CHARGEBACK_REQUESTED)).resolves.toBe(false);

      expect(prisma.platformSubscriptionPayment.updateMany).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
    });
  });
});
