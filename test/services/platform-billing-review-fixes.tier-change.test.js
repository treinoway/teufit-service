import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { changeTier } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  LIST_PRICES,
  VALID_CPF,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const HALFWAY = new Date('2027-04-16T12:00:00.000Z');
const RENEWAL_DUE_DATE = '2027-05-01';
const NEXT_PERIOD_END_DAY = '2027-06-01';
const ASAAS_CUSTOMER_ID = 'cus_review_change_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review_change_1';
const UPGRADE_PAYMENT_ID = 'pay_review_upgrade_1';
const OTHER_UPGRADE_PAYMENT_ID = 'pay_review_upgrade_2';
const RENEWAL_PAYMENT_ID = 'pay_review_renewal_1';
const FIRST_PAYMENT_ID = 'pay_review_first_1';
const STUDENTS_OVER_PRO_CAP = 5;
const STUDENTS_ON_DIAMOND = PLAN_LIMITS.PRO.studentCap + STUDENTS_OVER_PRO_CAP;
const CHANGE_NOT_ALLOWED_NOW = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.status,
  messageCode: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.messageCode,
});

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

describe('tier changes with platform billing on (review fixes)', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const seedPaidPlan = (tier, overrides = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES[tier].monthly,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        ...overrides,
      },
    }));
  };

  const seedActiveStudents = (count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${String(index + 1).padStart(2, '0')}`, {
        lastWorkoutAt: new Date(HALFWAY.getTime() - (index + 1) * DAY_MS),
      });
    }
  };

  const change = (tier) => changeTier(world.prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const deliverConfirmed = (payment) =>
    handleWebhookEvent(
      world.prisma,
      {
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: { customer: ASAAS_CUSTOMER_ID, billingType: ASAAS_BILLING_TYPES.PIX, ...payment },
      },
      logger,
    );

  const confirmUpgradeCharge = (tier, id = UPGRADE_PAYMENT_ID) =>
    deliverConfirmed({ id, value: 25, dueDate: '2027-04-16', externalReference: `upgrade:${tier}:trainer:${trainerId}` });

  const confirmRenewalStillSaying = (tier) => {
    vi.setSystemTime(PERIOD_END);
    return deliverConfirmed({
      id: RENEWAL_PAYMENT_ID,
      subscription: ASAAS_SUBSCRIPTION_ID,
      value: LIST_PRICES[tier].monthly,
      dueDate: RENEWAL_DUE_DATE,
      externalReference: `tier:${tier}:trainer:${trainerId}`,
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HALFWAY);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    enableBilling();
    asaasClient.createPayment.mockResolvedValue({ id: UPGRADE_PAYMENT_ID, invoiceUrl: 'https://sandbox.asaas.com/i/upgrade' });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true, id: UPGRADE_PAYMENT_ID });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'QR', payload: 'PIX-COPY-PASTE' });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('renewal charge that was generated before a paid upgrade', () => {
    describe('on a DIAMOND plan with no pending change', () => {
      beforeEach(() => {
        seedPaidPlan(DIAMOND);
        seedActiveStudents(STUDENTS_ON_DIAMOND);
      });

      it('should keep the DIAMOND tier when the renewal still says PRO', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(storedSubscription().tier).toBe(DIAMOND);
      });

      it('should keep the DIAMOND price when the renewal still carries the PRO value', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.DIAMOND.monthly, 2);
      });

      it('should not enforce the PRO student cap', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_ON_DIAMOND);
      });

      it('should still renew the period and keep the plan active', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(storedSubscription().status).toBe(ACTIVE);
        expect(utcDay(storedSubscription().currentPeriodEnd)).toBe(NEXT_PERIOD_END_DAY);
      });
    });

    it('should keep DIAMOND through the whole sequence: upgrade requested, upgrade paid, stale PRO renewal', async () => {
      seedPaidPlan(PRO);
      await change(DIAMOND);
      await confirmUpgradeCharge(DIAMOND);

      await confirmRenewalStillSaying(PRO);

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, pendingTier: null });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.DIAMOND.monthly, 2);
    });

    describe('on a DIAMOND plan with a downgrade to PRO scheduled', () => {
      beforeEach(() => {
        seedPaidPlan(DIAMOND, { pendingTier: PRO });
        seedActiveStudents(STUDENTS_ON_DIAMOND);
      });

      it('should apply PRO and its price when the renewal says PRO', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null });
        expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
      });

      it('should enforce the PRO student cap', async () => {
        await confirmRenewalStillSaying(PRO);

        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.PRO.studentCap);
      });
    });

    it('should still apply the purchased tier on the first charge of a DIAMOND trial checkout', async () => {
      seedPaidPlan(DIAMOND, {
        status: TRIALING,
        trialEndsAt: new Date(HALFWAY.getTime() + 5 * DAY_MS),
        checkoutPendingSince: new Date(HALFWAY.getTime() - DAY_MS / 24),
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: null,
        currentPeriodEnd: null,
      });

      await deliverConfirmed({
        id: FIRST_PAYMENT_ID,
        subscription: ASAAS_SUBSCRIPTION_ID,
        value: LIST_PRICES.PRO.monthly,
        dueDate: '2027-04-16',
        externalReference: `tier:${PRO}:trainer:${trainerId}`,
      });

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, checkoutPendingSince: null });
    });
  });

  describe('upgrade charge lifecycle', () => {
    it('should store the id of the upgrade charge on the subscription', async () => {
      seedPaidPlan(PRO);

      await change(DIAMOND);

      expect(storedSubscription()).toMatchObject({ pendingTier: DIAMOND, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });
    });

    it('should clear the stored charge id once the upgrade is paid', async () => {
      seedPaidPlan(PRO);
      await change(DIAMOND);

      await confirmUpgradeCharge(DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should delete the upgrade charge at Asaas when the pending upgrade is cancelled', async () => {
      seedPaidPlan(PRO, { pendingTier: DIAMOND, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });

      await change(PRO);

      expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
    });

    it('should clear the stored charge id when the pending upgrade is cancelled', async () => {
      seedPaidPlan(PRO, { pendingTier: DIAMOND, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });

      const result = await change(PRO);

      expect(result).toEqual({ tier: PRO, pendingTier: null });
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should delete the charge it created when an upgrade is requested and then cancelled', async () => {
      seedPaidPlan(PRO);
      await change(DIAMOND);

      await change(PRO);

      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
    });

    it('should delete no charge when a pending downgrade is cancelled', async () => {
      seedPaidPlan(DIAMOND, { pendingTier: PRO });

      await change(DIAMOND);

      expect(asaasClient.deletePayment).not.toHaveBeenCalled();
    });
  });

  describe('another change while one is pending', () => {
    it.each([
      ['a higher tier while an upgrade awaits payment', STARTER, PRO, DIAMOND, UPGRADE_PAYMENT_ID],
      ['the same upgrade again', PRO, DIAMOND, DIAMOND, UPGRADE_PAYMENT_ID],
      ['an upgrade while a downgrade is scheduled', PRO, STARTER, DIAMOND, null],
      ['a lower tier while a downgrade is scheduled', DIAMOND, PRO, STARTER, null],
      ['a downgrade while an upgrade awaits payment', PRO, DIAMOND, STARTER, UPGRADE_PAYMENT_ID],
    ])('should answer 409 when asked for %s', async (_label, tier, pendingTier, requestedTier, pendingUpgradePaymentId) => {
      seedPaidPlan(tier, { pendingTier, pendingUpgradePaymentId });

      await expect(change(requestedTier)).rejects.toMatchObject(CHANGE_NOT_ALLOWED_NOW);
    });

    it('should create no second charge and leave the pending upgrade as it was', async () => {
      seedPaidPlan(STARTER, { pendingTier: PRO, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });

      await change(DIAMOND).catch(() => {});

      expect(asaasClient.createPayment).not.toHaveBeenCalled();
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ tier: STARTER, pendingTier: PRO, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });
    });
  });

  describe('change while the subscription is cancelled at the end of the period', () => {
    it.each([
      ['an upgrade', DIAMOND],
      ['a downgrade', STARTER],
    ])('should answer 409 for %s', async (_label, requestedTier) => {
      seedPaidPlan(PRO, { cancelAtPeriodEnd: true });

      await expect(change(requestedTier)).rejects.toMatchObject(CHANGE_NOT_ALLOWED_NOW);
    });

    it('should charge nothing and schedule nothing', async () => {
      seedPaidPlan(PRO, { cancelAtPeriodEnd: true });

      await change(DIAMOND).catch(() => {});

      expect(asaasClient.createPayment).not.toHaveBeenCalled();
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, cancelAtPeriodEnd: true });
    });
  });

  describe('confirmed upgrade charge that no longer matches the pending change', () => {
    it('should keep the tier and the price when no change is pending', async () => {
      seedPaidPlan(PRO);

      await confirmUpgradeCharge(DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
    });

    it('should keep the tier and the pending change when the charge pays for another tier', async () => {
      seedPaidPlan(STARTER, { pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_UPGRADE_PAYMENT_ID });

      await confirmUpgradeCharge(PRO);

      expect(storedSubscription()).toMatchObject({ tier: STARTER, pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_UPGRADE_PAYMENT_ID });
    });

    it('should not reactivate blocked students for a charge that does not match', async () => {
      seedPaidPlan(PRO);
      seedActiveStudents(PLAN_LIMITS.PRO.studentCap);
      seedStudent(world, trainerId, 'student-blocked', { activeOnPlan: false });

      await confirmUpgradeCharge(DIAMOND);

      expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.PRO.studentCap);
    });

    it('should keep the tier when an upgrade is requested, cancelled and then paid anyway', async () => {
      seedPaidPlan(PRO);
      await change(DIAMOND);
      await change(PRO);

      await confirmUpgradeCharge(DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null });
    });
  });
});
