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
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PAST_DUE_GRACE_DAYS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  LIST_PRICES,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const TODAY = '2027-01-10';
const ASAAS_CUSTOMER_ID = 'cus_review2_confirm_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review2_confirm_1';
const RENEWAL_PAYMENT_ID = 'pay_review2_renewal_1';
const UPGRADE_PAYMENT_ID = 'pay_review2_upgrade_1';
const OTHER_UPGRADE_PAYMENT_ID = 'pay_review2_upgrade_2';
const UPGRADE_CHARGE_VALUE = 25;
const STUDENT_COUNT = 5;
const BLOCKED_STUDENT_ID = 'student-blocked';

// Builds a date `days` before NOW (fractions allowed).
function daysAgo(days) {
  return new Date(NOW.getTime() - days * DAY_MS);
}

const LINKED_TO_ASAAS = Object.freeze({
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  billingCycle: MONTHLY,
});

const PAST_DUE_BEYOND_GRACE = Object.freeze({
  status: PAST_DUE,
  pastDueSince: daysAgo(PAST_DUE_GRACE_DAYS + 0.1),
  currentPeriodEnd: daysAgo(PAST_DUE_GRACE_DAYS + 0.1),
});

const ROWS_THE_JOB_DOWNGRADES_WHILE_THE_WEBHOOK_RUNS = [
  {
    label: 'a PAST_DUE plan beyond the grace period',
    subscription: { ...LINKED_TO_ASAAS, ...PAST_DUE_BEYOND_GRACE, tier: PLATINUM, priceAmount: LIST_PRICES.PLATINUM.monthly },
    paidTier: PLATINUM,
  },
  {
    label: 'a cancelled plan whose period is over',
    subscription: {
      ...LINKED_TO_ASAAS,
      tier: PRO,
      status: ACTIVE,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: daysAgo(0.1),
      priceAmount: LIST_PRICES.PRO.monthly,
    },
    paidTier: PRO,
  },
];

describe('PAYMENT_CONFIRMED racing the billing job (review round 2)', () => {
  let world;
  let trainerId;
  let httpClient;
  let emailHandler;
  let jobLogger;
  let webhookLogger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedActiveStudents = (count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: daysAgo(index + 1) });
    }
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const runJob = () =>
    runPlatformBillingJob(world.prisma, { now: NOW, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger: jobLogger });

  const prismaWhereTheJobRunsAfterTheFirstRead = () => {
    let jobRan = false;
    const runJobAfterReading = async (original, args) => {
      const row = await original(args);
      if (!jobRan && row?.trainerId === trainerId) {
        jobRan = true;
        await runJob();
      }
      return row;
    };
    return wrapBillingPrisma(world.prisma, {
      overrides: { platformSubscription: { findFirst: runJobAfterReading, findUnique: runJobAfterReading } },
    });
  };

  const deliverConfirmed = (prisma, payment) =>
    handleWebhookEvent(
      prisma,
      {
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: { customer: ASAAS_CUSTOMER_ID, billingType: ASAAS_BILLING_TYPES.PIX, dueDate: TODAY, ...payment },
      },
      webhookLogger,
      { config: ASAAS_CONFIG, httpClient },
    );

  const renewalOf = (tier) => ({
    id: RENEWAL_PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    value: LIST_PRICES[tier].monthly,
    externalReference: `tier:${tier}:trainer:${trainerId}`,
  });

  const upgradeChargeTo = (tier, id = UPGRADE_PAYMENT_ID) => ({
    id,
    value: UPGRADE_CHARGE_VALUE,
    externalReference: `upgrade:${tier}:trainer:${trainerId}`,
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    emailHandler = createBillingEmailHandler();
    jobLogger = createLogger();
    webhookLogger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_THE_JOB_DOWNGRADES_WHILE_THE_WEBHOOK_RUNS)(
    'renewal of $label: the job downgrades the row between the read and the write of the webhook',
    ({ subscription, paidTier }) => {
      let prisma;

      beforeEach(() => {
        seedPlan(subscription);
        seedActiveStudents(STUDENT_COUNT);
        prisma = prismaWhereTheJobRunsAfterTheFirstRead();
      });

      it('should leave the row on FREE with no Asaas link', async () => {
        await deliverConfirmed(prisma, renewalOf(paidTier));

        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
      });

      it('should log an error that names the payment', async () => {
        await deliverConfirmed(prisma, renewalOf(paidTier));

        expect(webhookLogger.error).toHaveBeenCalledWith(
          expect.objectContaining({ paymentId: RENEWAL_PAYMENT_ID }),
          expect.any(String),
        );
      });

      it('should still record the payment as confirmed', async () => {
        await deliverConfirmed(prisma, renewalOf(paidTier));

        expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({
          subscriptionId: storedSubscription().id,
          status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        });
      });

      it('should not throw', async () => {
        await expect(deliverConfirmed(prisma, renewalOf(paidTier))).resolves.toBe(true);
      });

      it('should keep the students at the FREE cap', async () => {
        await deliverConfirmed(prisma, renewalOf(paidTier));

        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      });
    },
  );

  describe('upgrade charge of a PAST_DUE plan: the job downgrades the row between the read and the write of the webhook', () => {
    let prisma;

    beforeEach(() => {
      seedPlan({
        ...LINKED_TO_ASAAS,
        ...PAST_DUE_BEYOND_GRACE,
        tier: PRO,
        priceAmount: LIST_PRICES.PRO.monthly,
        pendingTier: PLATINUM,
        pendingUpgradePaymentId: UPGRADE_PAYMENT_ID,
      });
      seedActiveStudents(STUDENT_COUNT);
      prisma = prismaWhereTheJobRunsAfterTheFirstRead();
    });

    it('should leave the row on FREE with no Asaas link and no pending change', async () => {
      await deliverConfirmed(prisma, upgradeChargeTo(PLATINUM));

      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null, pendingTier: null });
    });

    it('should keep the students at the FREE cap', async () => {
      await deliverConfirmed(prisma, upgradeChargeTo(PLATINUM));

      expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
    });

    it('should still record the payment as confirmed and not throw', async () => {
      await expect(deliverConfirmed(prisma, upgradeChargeTo(PLATINUM))).resolves.toBe(true);

      expect(storedPayment(UPGRADE_PAYMENT_ID)).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.CONFIRMED });
    });
  });

  describe('upgrade charge matched on the stored payment id', () => {
    const seedPaidProWithPendingUpgrade = (pendingUpgradePaymentId) => {
      seedPlan({
        ...LINKED_TO_ASAAS,
        tier: PRO,
        status: ACTIVE,
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: daysAgo(10),
        currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY_MS),
        pendingTier: PLATINUM,
        pendingUpgradePaymentId,
      });
    };

    it('should keep the tier, the price and the pending change when the confirmed charge has another id', async () => {
      seedPaidProWithPendingUpgrade(UPGRADE_PAYMENT_ID);

      await deliverConfirmed(world.prisma, upgradeChargeTo(PLATINUM, OTHER_UPGRADE_PAYMENT_ID));

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        pendingTier: PLATINUM,
        pendingUpgradePaymentId: UPGRADE_PAYMENT_ID,
      });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
    });

    it('should keep a blocked student blocked when the confirmed charge has another id', async () => {
      seedPaidProWithPendingUpgrade(UPGRADE_PAYMENT_ID);
      seedStudent(world, trainerId, BLOCKED_STUDENT_ID, { activeOnPlan: false });

      await deliverConfirmed(world.prisma, upgradeChargeTo(PLATINUM, OTHER_UPGRADE_PAYMENT_ID));

      expect(activeStudentIds(world, trainerId)).not.toContain(BLOCKED_STUDENT_ID);
    });

    it('should keep the tier when the pending change stores no charge id', async () => {
      seedPaidProWithPendingUpgrade(null);

      await deliverConfirmed(world.prisma, upgradeChargeTo(PLATINUM));

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: PLATINUM });
    });

    it('should still apply the upgrade when the confirmed charge is the stored one', async () => {
      seedPaidProWithPendingUpgrade(UPGRADE_PAYMENT_ID);

      await deliverConfirmed(world.prisma, upgradeChargeTo(PLATINUM));

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });
});
