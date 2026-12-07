import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { changeTier } from '../../src/services/asaas-subscription-service.js';
import { AppError } from '../../src/errors/app-error.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_ERRORS,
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
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const HALFWAY = new Date('2027-04-16T12:00:00.000Z');
const ONE_HOUR_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - HOUR_MS);
const ASAAS_CUSTOMER_ID = 'cus_review2_change_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review2_change_1';
const UPGRADE_PAYMENT_ID = 'pay_review2_change';
const FULFILLED = 'fulfilled';
const REJECTED = 'rejected';
const CONFLICT = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.status,
  messageCode: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.messageCode,
});
const CHANGE_NOT_ALLOWED = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.status,
  error: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.messageCode,
});

// Builds the failure of an Asaas call or a database write, as the service would see it.
function stepFailure(error) {
  return new AppError({ httpStatus: 502, error, messageCode: 'platformPlan.checkoutFailed', message: `${error} failed` });
}

describe('changeTier with platform billing on (review round 2)', () => {
  let world;
  let trainerId;
  let httpClient;
  let payableAtAsaas;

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

  const changeWith = (prisma, tier) => changeTier(prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HALFWAY);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling();
    payableAtAsaas = new Set();
    let created = 0;
    asaasClient.createPayment.mockImplementation(async () => {
      created += 1;
      const id = `${UPGRADE_PAYMENT_ID}_${created}`;
      payableAtAsaas.add(id);
      return { id, invoiceUrl: `https://sandbox.asaas.com/i/${id}` };
    });
    asaasClient.deletePayment.mockImplementation(async (_httpClient, _config, asaasPaymentId) => {
      payableAtAsaas.delete(asaasPaymentId);
      return { deleted: true, id: asaasPaymentId };
    });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'QR', payload: 'PIX-COPY-PASTE' });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each([
    ['the same tier', PLATINUM, PLATINUM],
    ['two different tiers', PLATINUM, DIAMOND],
  ])('two upgrades to %s requested at the same time', (_label, firstTier, secondTier) => {
    let outcomes;

    beforeEach(async () => {
      seedPaidPlan(PRO);
      const prisma = wrapBillingPrisma(world.prisma, { serializeTransactions: true });

      outcomes = await Promise.allSettled([changeWith(prisma, firstTier), changeWith(prisma, secondTier)]);
    });

    it('should create exactly one charge at Asaas', () => {
      expect(asaasClient.createPayment).toHaveBeenCalledOnce();
    });

    it('should let one request through and answer the other with 409 resource.conflict', () => {
      const refused = outcomes.filter((outcome) => outcome.status === REJECTED);

      expect(outcomes.filter((outcome) => outcome.status === FULFILLED)).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0].reason).toMatchObject(CONFLICT);
    });

    it('should store the one charge that stays payable', () => {
      const [survivor] = [...payableAtAsaas];

      expect(payableAtAsaas.size).toBe(1);
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingUpgradePaymentId: survivor });
    });
  });

  describe('when Asaas refuses the new subscription price after the upgrade charge was created', () => {
    let failure;

    beforeEach(() => {
      seedPaidPlan(PRO);
      failure = stepFailure('ASAAS_REPRICE');
      asaasClient.updateSubscription.mockRejectedValue(failure);
    });

    it('should rethrow the Asaas error', async () => {
      await expect(changeWith(world.prisma, PLATINUM)).rejects.toBe(failure);
    });

    it('should leave no payable upgrade charge at Asaas', async () => {
      await changeWith(world.prisma, PLATINUM).catch(() => {});

      expect(payableAtAsaas.size).toBe(0);
    });

    it('should leave no pending change on the row', async () => {
      await changeWith(world.prisma, PLATINUM).catch(() => {});

      expect(payableAtAsaas.size).toBe(0);
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });

  describe('when the database write fails after the upgrade charge was created', () => {
    let failure;
    let prisma;

    beforeEach(() => {
      seedPaidPlan(PRO);
      failure = stepFailure('DATABASE_DOWN');
      const failWhenStoringTheCharge = (original, args) =>
        args?.data?.pendingUpgradePaymentId ? Promise.reject(failure) : original(args);
      prisma = wrapBillingPrisma(world.prisma, {
        overrides: { platformSubscription: { update: failWhenStoringTheCharge, updateMany: failWhenStoringTheCharge } },
      });
    });

    it('should rethrow the database error', async () => {
      await expect(changeWith(prisma, PLATINUM)).rejects.toBe(failure);
    });

    it('should delete the charge it created at Asaas', async () => {
      await changeWith(prisma, PLATINUM).catch(() => {});

      expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, `${UPGRADE_PAYMENT_ID}_1`);
    });

    it('should leave no pending change on the row', async () => {
      await changeWith(prisma, PLATINUM).catch(() => {});

      expect(payableAtAsaas.size).toBe(0);
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });

  describe('change while the subscription is PAST_DUE', () => {
    const seedPastDuePlan = (tier) => seedPaidPlan(tier, { status: PAST_DUE, pastDueSince: new Date(HALFWAY.getTime() - DAY_MS) });

    it.each([
      ['an upgrade', PRO, PLATINUM],
      ['a downgrade', PRO, STARTER],
    ])('should answer 409 resource.conflict for %s', async (_label, tier, requestedTier) => {
      seedPastDuePlan(tier);

      await expect(changeWith(world.prisma, requestedTier)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
    });

    it('should charge nothing, reprice nothing and keep the tier', async () => {
      seedPastDuePlan(PRO);

      await changeWith(world.prisma, PLATINUM).catch(() => {});

      expect(asaasClient.createPayment).not.toHaveBeenCalled();
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE, pendingTier: null });
    });

    it('should answer 409 for an upgrade whose prorated difference is under the Asaas minimum', async () => {
      vi.setSystemTime(ONE_HOUR_BEFORE_PERIOD_END);
      seedPastDuePlan(PRO);

      await expect(changeWith(world.prisma, PLATINUM)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
    });

    it('should not apply for free an upgrade whose prorated difference is under the Asaas minimum', async () => {
      vi.setSystemTime(ONE_HOUR_BEFORE_PERIOD_END);
      seedPastDuePlan(PRO);

      await changeWith(world.prisma, PLATINUM).catch(() => {});

      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
    });
  });
});
