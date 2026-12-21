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
import { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  activeStudentIds,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  MOVED_TO_FREE,
  RESOURCE_CONFLICT,
  prismaWithWriteAfterFirstRead,
  writeSubscription,
} from '../helpers/platform-billing-review3-world.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  PAID_EARLY_AT,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  BEFORE_PAYING,
  EIGHT_DAYS_AFTER_PAYING,
  FIRST_PAYMENT_ID,
  GUARANTEE_DAYS,
  GUARANTEE_ENDS_AT,
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  PAID_AT,
  SECOND_PAYMENT_ID,
  calledMethods,
  createCancelSpyPrisma,
  firstPaymentData,
  paidPlanRow,
  seedAiActions,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED, PENDING } = ASAAS_PAYMENT_STATUSES;
const SCHEDULED_WITHOUT_REFUND = Object.freeze({ cancelAtPeriodEnd: true, refunded: false });
const STUDENT_COUNT = 5;
const ONE_OVER_THE_AI_LIMIT = GUARANTEE_MAX_AI_ACTIONS + 1;
const SPY_TRAINER_ID = 'trainer-guarantee-flag-off';
const SPY_SUBSCRIPTION_ROW_ID = 'platsub-guarantee-flag-off';

const PAID_TIER_CASES_OUTSIDE_THE_GUARANTEE = [
  {
    label: 'paid 8 days ago',
    now: EIGHT_DAYS_AFTER_PAYING,
    arrange: () => {},
  },
  {
    label: 'cancelled exactly when the 7 days ended',
    now: GUARANTEE_ENDS_AT,
    arrange: () => {},
  },
  {
    label: '21 iArnold actions since the payment',
    now: INSIDE_GUARANTEE,
    arrange: (world, trainerId) => seedAiActions(world, trainerId, ONE_OVER_THE_AI_LIMIT, INSIDE_GUARANTEE),
  },
  {
    label: 'a second confirmed payment exists',
    now: INSIDE_GUARANTEE,
    arrange: (world, _trainerId, subscriptionId) =>
      seedPayment(world, subscriptionId, { asaasPaymentId: SECOND_PAYMENT_ID, paidAt: INSIDE_GUARANTEE }),
  },
  {
    label: 'an earlier payment was already refunded',
    now: INSIDE_GUARANTEE,
    arrange: (world, _trainerId, subscriptionId) =>
      seedPayment(world, subscriptionId, { asaasPaymentId: SECOND_PAYMENT_ID, status: REFUNDED, paidAt: BEFORE_PAYING }),
  },
];

describe('asaas-subscription-service: cancelAtPeriodEnd outside the 7-day guarantee keeps scheduling the cancellation', () => {
  let world;
  let trainerId;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = FIRST_PAYMENT_ID) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const cancelWith = (prisma) => cancelAtPeriodEnd(prisma, ASAAS_CONFIG, httpClient, trainerId);

  const cancel = () => cancelWith(world.prisma);

  const seedPaidTrainer = () => {
    ({ trainerId } = seedTrainer(world, { subscription: paidPlanRow() }));
    seedPayment(world, storedSubscription().id);
    seedStudentsByRecency(world, trainerId, STUDENT_COUNT, INSIDE_GUARANTEE);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    httpClient = vi.fn();
    asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(PAID_TIER_CASES_OUTSIDE_THE_GUARANTEE)('a paid tier: $label', ({ now, arrange }) => {
    beforeEach(() => {
      seedPaidTrainer();
      arrange(world, trainerId, storedSubscription().id);
      vi.setSystemTime(now);
    });

    it('should answer the scheduled cancellation with refunded false', async () => {
      await expect(cancel()).resolves.toEqual(SCHEDULED_WITHOUT_REFUND);
    });

    it('should not ask Asaas for a refund', async () => {
      await cancel();

      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });

    it('should keep the payment CONFIRMED', async () => {
      await cancel();

      expect(storedPayment()).toMatchObject({ status: CONFIRMED });
    });

    it('should keep the paid tier with the cancellation scheduled', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should tell Asaas to stop billing at the next cycle and never delete the subscription', async () => {
      await cancel();

      expect(asaasClient.cancelSubscriptionAtNextCycle).toHaveBeenCalledTimes(1);
      expect(asaasClient.cancelSubscriptionAtNextCycle).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should pause no student', async () => {
      await cancel();

      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENT_COUNT);
    });
  });

  describe('a paid tier without any stored payment (plan from before payments were recorded)', () => {
    beforeEach(() => {
      ({ trainerId } = seedTrainer(world, { subscription: paidPlanRow() }));
    });

    it('should answer the scheduled cancellation with refunded false', async () => {
      await expect(cancel()).resolves.toEqual(SCHEDULED_WITHOUT_REFUND);
    });

    it('should schedule the cancellation and ask for no refund', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });
  });

  describe('a BETA trainer who paid the first charge early 8 days ago', () => {
    beforeEach(() => {
      ({ trainerId } = seedTrainer(world, { subscription: betaRowPaidEarly() }));
      seedPayment(world, storedSubscription().id, {
        asaasPaymentId: EARLY_PAYMENT_ID,
        amount: FOUNDER_PRO_MONTHLY,
        dueDate: PAID_PERIOD_START,
        paidAt: PAID_EARLY_AT,
      });
      seedStudentsByRecency(world, trainerId, STUDENT_COUNT, PAID_EARLY_AT);
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + (GUARANTEE_DAYS + 1) * DAY_MS));
      asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: EARLY_ASAAS_SUBSCRIPTION_ID });
    });

    it('should answer the scheduled cancellation with refunded false', async () => {
      await expect(cancel()).resolves.toEqual(SCHEDULED_WITHOUT_REFUND);
    });

    it('should stay BETA with the bought plan waiting and the cancellation scheduled', async () => {
      await cancel();

      expect(storedSubscription()).toMatchObject({
        tier: BETA,
        pendingTier: PRO,
        cancelAtPeriodEnd: true,
        asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID,
      });
    });

    it('should ask for no refund and keep the early payment CONFIRMED', async () => {
      await cancel();

      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
      expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
    });

    it('should tell Asaas to stop billing at the next cycle', async () => {
      await cancel();

      expect(asaasClient.cancelSubscriptionAtNextCycle).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });

  describe('a paid tier outside the guarantee whose row changes between the read and the write (regression guard)', () => {
    let prisma;

    beforeEach(() => {
      seedPaidTrainer();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);
      prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, MOVED_TO_FREE));
    });

    it('should answer 409 resource.conflict', async () => {
      await expect(cancelWith(prisma)).rejects.toMatchObject(RESOURCE_CONFLICT);
    });

    it('should not schedule a cancellation on the FREE row and ask for no refund', async () => {
      await cancelWith(prisma).catch(() => {});

      expect(storedSubscription()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false });
      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });
  });

  describe('an unpaid checkout cancelled inside what would be the guarantee (regression guard)', () => {
    beforeEach(() => {
      ({ trainerId } = seedTrainer(world, { subscription: paidPlanRow({ tier: FREE, checkoutPendingSince: PAID_AT }) }));
      seedPayment(world, storedSubscription().id, { status: PENDING, paidAt: null });
    });

    it('should drop the checkout without scheduling anything', async () => {
      await expect(cancel()).resolves.toMatchObject({ cancelAtPeriodEnd: false });

      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null, checkoutPendingSince: null });
    });

    it('should ask for no refund and never answer refunded true', async () => {
      const result = await cancel();

      expect(result.refunded ?? false).toBe(false);
      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });
  });
});

describe('asaas-subscription-service: cancelAtPeriodEnd with platform billing off ignores the guarantee (regression guard)', () => {
  let prisma;
  let httpClient;

  const cancel = () => cancelAtPeriodEnd(prisma, ASAAS_CONFIG, httpClient, SPY_TRAINER_ID);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    setBillingConfig({ enabled: false });
    httpClient = vi.fn();
    const subscription = { id: SPY_SUBSCRIPTION_ROW_ID, trainerId: SPY_TRAINER_ID, cancelAtPeriodEnd: false, checkoutPendingSince: null, ...paidPlanRow() };
    prisma = createCancelSpyPrisma({ subscription, payment: { id: 'payment-row-1', ...firstPaymentData(SPY_SUBSCRIPTION_ROW_ID) } });
    asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID });
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should answer exactly the scheduled cancellation, as before', async () => {
    await expect(cancel()).resolves.toEqual({ cancelAtPeriodEnd: true });
  });

  it('should store the cancellation with the unconditional update, as before', async () => {
    await cancel();

    expect(prisma.platformSubscription.update).toHaveBeenCalledTimes(1);
    expect(prisma.platformSubscription.update).toHaveBeenCalledWith({ where: { trainerId: SPY_TRAINER_ID }, data: { cancelAtPeriodEnd: true } });
    expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
  });

  it('should read the subscription row once and nothing else of it', async () => {
    await cancel();

    expect(calledMethods(prisma.platformSubscription).sort()).toEqual(['findUnique', 'update']);
    expect(prisma.platformSubscription.findUnique).toHaveBeenCalledTimes(1);
  });

  it('should never query or write the payment rows', async () => {
    await cancel();

    expect(calledMethods(prisma.platformSubscriptionPayment)).toEqual([]);
  });

  it('should never count the iArnold actions', async () => {
    await cancel();

    expect(calledMethods(prisma.aiUsageEvent)).toEqual([]);
  });

  it('should stop billing at the next cycle and ask for no refund', async () => {
    await cancel();

    expect(asaasClient.cancelSubscriptionAtNextCycle).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    expect(asaasClient.refundPayment).not.toHaveBeenCalled();
  });
});
