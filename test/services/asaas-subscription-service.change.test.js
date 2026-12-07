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
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  FOUNDER_PRICES,
  LIST_PRICES,
  VALID_CPF,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const HALFWAY = new Date('2027-04-16T12:00:00.000Z');
const RENEWAL_DUE_DATE = '2027-05-01';
const ASAAS_CUSTOMER_ID = 'cus_change_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_change_1';
const UPGRADE_PAYMENT_ID = 'pay_upgrade_1';
const UPGRADE_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_upgrade_1';
const RENEWAL_PAYMENT_ID = 'pay_renewal_1';
const HALF_PRO_TO_PLATINUM = (LIST_PRICES.PLATINUM.monthly - LIST_PRICES.PRO.monthly) / 2;
const HALF_FOUNDER_PRO_TO_PLATINUM = (FOUNDER_PRICES.PLATINUM.monthly - FOUNDER_PRICES.PRO.monthly) / 2;
const STUDENTS_OVER_PRO_CAP = 5;

describe('changeTier with platform billing on', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const seedPaidPlan = (tier, priceAmount, overrides = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        ...overrides,
      },
    }));
  };

  const seedStudents = ({ active, blocked = 0 }) => {
    for (let index = 0; index < active + blocked; index += 1) {
      seedStudent(world, trainerId, `student-${String(index + 1).padStart(2, '0')}`, {
        activeOnPlan: index < active,
        lastWorkoutAt: new Date(HALFWAY.getTime() - (index + 1) * DAY_MS),
      });
    }
  };

  const change = (tier) => changeTier(world.prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const subscriptionValuesSentToAsaas = () =>
    asaasClient.updateSubscription.mock.calls.map(([, , , updates]) => updates.value).filter((value) => value !== undefined);

  const confirmUpgradePayment = () => {
    const [, , payload] = asaasClient.createPayment.mock.calls[0];
    return handleWebhookEvent(
      world.prisma,
      {
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: {
          id: UPGRADE_PAYMENT_ID,
          customer: ASAAS_CUSTOMER_ID,
          value: payload.value,
          dueDate: payload.dueDate,
          billingType: payload.billingType ?? ASAAS_BILLING_TYPES.PIX,
          externalReference: payload.externalReference,
        },
      },
      logger,
    );
  };

  const confirmRenewal = (originalTier) => {
    vi.setSystemTime(PERIOD_END);
    const referencesSent = asaasClient.updateSubscription.mock.calls
      .map(([, , , updates]) => updates.externalReference)
      .filter(Boolean);
    return handleWebhookEvent(
      world.prisma,
      {
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: {
          id: RENEWAL_PAYMENT_ID,
          subscription: ASAAS_SUBSCRIPTION_ID,
          customer: ASAAS_CUSTOMER_ID,
          value: subscriptionValuesSentToAsaas().at(-1),
          dueDate: RENEWAL_DUE_DATE,
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: referencesSent.at(-1) ?? `tier:${originalTier}:trainer:${trainerId}`,
        },
      },
      logger,
    );
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HALFWAY);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    enableBilling();
    asaasClient.createPayment.mockResolvedValue({ id: UPGRADE_PAYMENT_ID, invoiceUrl: UPGRADE_PAYMENT_URL });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'QR', payload: 'PIX-COPY-PASTE' });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
    asaasClient.getCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('upgrade PRO to PLATINUM halfway through the period', () => {
    beforeEach(() => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);
      seedStudents({ active: PLAN_LIMITS.PRO.studentCap, blocked: STUDENTS_OVER_PRO_CAP });
    });

    it('should answer the current tier, the pending tier and the prorated charge', async () => {
      const result = await change(PLATINUM);

      expect(result).toMatchObject({ tier: PRO, pendingTier: PLATINUM, checkoutUrl: UPGRADE_PAYMENT_URL });
      expect(result.amount).toBeCloseTo(HALF_PRO_TO_PLATINUM, 2);
    });

    it('should carry the Pix fields of the contract in the answer', async () => {
      const result = await change(PLATINUM);

      expect(result).toHaveProperty('qrCode');
      expect(result).toHaveProperty('pixCopyPaste');
    });

    it('should create one one-off charge at Asaas for the prorated difference', async () => {
      await change(PLATINUM);

      expect(asaasClient.createPayment).toHaveBeenCalledOnce();
      expect(asaasClient.createPayment).toHaveBeenCalledWith(
        httpClient,
        ASAAS_CONFIG,
        expect.objectContaining({ customer: ASAAS_CUSTOMER_ID, value: expect.closeTo(HALF_PRO_TO_PLATINUM, 2) }),
      );
    });

    it('should keep the tier and store the pending tier until the charge is confirmed', async () => {
      await change(PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: PLATINUM });
    });

    it('should keep the blocked students blocked until the charge is confirmed', async () => {
      await change(PLATINUM);

      expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.PRO.studentCap);
    });

    it('should flip the tier and clear the pending tier when the charge is confirmed', async () => {
      await change(PLATINUM);

      await confirmUpgradePayment();

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null, status: ACTIVE });
    });

    it('should reactivate the blocked students when the charge is confirmed', async () => {
      await change(PLATINUM);

      await confirmUpgradePayment();

      expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.PRO.studentCap + STUDENTS_OVER_PRO_CAP);
    });

    it('should not move the billing period when the one-off charge is confirmed', async () => {
      await change(PLATINUM);

      await confirmUpgradePayment();

      expect(storedSubscription().currentPeriodEnd.getTime()).toBe(PERIOD_END.getTime());
    });

    it('should charge the new price on the following renewals', async () => {
      await change(PLATINUM);

      await confirmUpgradePayment();

      expect(subscriptionValuesSentToAsaas().at(-1)).toBeCloseTo(LIST_PRICES.PLATINUM.monthly, 2);
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PLATINUM.monthly, 2);
    });
  });

  describe('upgrade of a founder subscription', () => {
    beforeEach(() => {
      seedPaidPlan(PRO, FOUNDER_PRICES.PRO.monthly, { founderPricing: true });
    });

    it('should prorate the difference between the founder prices', async () => {
      const result = await change(PLATINUM);

      expect(result.amount).toBeCloseTo(HALF_FOUNDER_PRO_TO_PLATINUM, 2);
    });

    it('should keep the founder price of the new tier after the charge is confirmed', async () => {
      await change(PLATINUM);

      await confirmUpgradePayment();

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, founderPricing: true });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(FOUNDER_PRICES.PLATINUM.monthly, 2);
    });
  });

  describe('downgrade PLATINUM to PRO', () => {
    beforeEach(() => {
      seedPaidPlan(PLATINUM, LIST_PRICES.PLATINUM.monthly);
      seedStudents({ active: PLAN_LIMITS.PRO.studentCap + STUDENTS_OVER_PRO_CAP });
    });

    it('should answer the current tier, the pending tier and when it takes effect', async () => {
      const result = await change(PRO);

      expect(result).toMatchObject({ tier: PLATINUM, pendingTier: PRO });
      expect(new Date(result.effectiveAt).getTime()).toBe(PERIOD_END.getTime());
    });

    it('should keep the tier and store the pending tier until the next renewal', async () => {
      await change(PRO);

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: PRO });
    });

    it('should keep every student active until the next renewal', async () => {
      await change(PRO);

      expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.PRO.studentCap + STUDENTS_OVER_PRO_CAP);
    });

    it('should not create a one-off charge', async () => {
      await change(PRO);

      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should lower the price of the Asaas subscription for the next cycle', async () => {
      await change(PRO);

      expect(subscriptionValuesSentToAsaas().at(-1)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
    });

    it('should apply the pending tier when the next renewal is confirmed', async () => {
      await change(PRO);

      await confirmRenewal(PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, status: ACTIVE });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
    });

    it('should enforce the PRO cap on the most recently active students when the renewal is confirmed', async () => {
      await change(PRO);

      await confirmRenewal(PLATINUM);

      const expected = Array.from({ length: PLAN_LIMITS.PRO.studentCap }, (_, index) => `student-${String(index + 1).padStart(2, '0')}`);
      expect(activeStudentIds(world, trainerId)).toEqual(expected);
    });
  });

  describe('STARTER in the tier order', () => {
    it('should treat PRO to STARTER as a downgrade applied at the next renewal', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      const result = await change(STARTER);

      expect(result).toMatchObject({ tier: PRO, pendingTier: STARTER });
      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should treat STARTER to PRO as an upgrade paid through a prorated charge', async () => {
      seedPaidPlan(STARTER, LIST_PRICES.STARTER.monthly);

      const result = await change(PRO);

      expect(result).toMatchObject({ tier: STARTER, pendingTier: PRO });
      expect(result.amount).toBeCloseTo((LIST_PRICES.PRO.monthly - LIST_PRICES.STARTER.monthly) / 2, 2);
    });
  });
});
