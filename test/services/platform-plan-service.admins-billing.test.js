import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { assertCanUseAi, buildPlatformPlanForMe, getTrainerPlan } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PAST_DUE_GRACE_DAYS,
  PLAN_LIMITS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TRIAL_AI_MESSAGES_PER_DAY,
  TRIAL_TIER,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  activeStudentIds,
  restoreBillingConfig,
  seedStudent,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_admins_plan';
const PAID_PAYMENT_ID = 'pay_admins_plan';
const DAYS_SINCE_PAYMENT = 2;
const DAYS_PAST_GRACE = PAST_DUE_GRACE_DAYS + 3;
const STUDENTS_OVER_FREE_CAP = PLAN_LIMITS.FREE.studentCap + 2;
const MESSAGES_OVER_TRIAL_CAP = TRIAL_AI_MESSAGES_PER_DAY + 1;
const AI_ACTIONS_OVER_ANY_CAP = 50;

const PAID_PRO_PLAN = Object.freeze({
  tier: PRO,
  status: ACTIVE,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  billingCycle: ASAAS_CYCLES.MONTHLY,
  priceAmount: LIST_PRICES.PRO.monthly,
  currentPeriodStart: new Date(NOW.getTime() - DAYS_SINCE_PAYMENT * DAY_MS),
  currentPeriodEnd: new Date(NOW.getTime() + 28 * DAY_MS),
});

const LONG_PAST_DUE_PLAN = Object.freeze({
  tier: PRO,
  status: PAST_DUE,
  pastDueSince: new Date(NOW.getTime() - DAYS_PAST_GRACE * DAY_MS),
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
});

const TRIAL_PLAN = Object.freeze({
  tier: TRIAL_TIER,
  status: TRIALING,
  trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS),
});

describe('platform-plan-service with PLATFORM_BILLING_ENABLED=admins', () => {
  let world;

  const storedSubscription = (trainerId) => world.row('platformSubscription', { trainerId });

  const seedPaidPayment = (trainerId) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId: storedSubscription(trainerId).id,
      asaasPaymentId: PAID_PAYMENT_ID,
      amount: LIST_PRICES.PRO.monthly,
      billingType: ASAAS_BILLING_TYPES.PIX,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      dueDate: PAID_PRO_PLAN.currentPeriodStart,
      paidAt: PAID_PRO_PLAN.currentPeriodStart,
      createdAt: PAID_PRO_PLAN.currentPeriodStart,
    });

  const seedStudents = (trainerId, count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${trainerId}-${index + 1}`, {
        lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS),
      });
    }
  };

  const seedMessagesToday = (trainerId, count) => {
    for (let index = 0; index < count; index += 1) {
      world.insert('aiMessageEvent', { trainerId, createdAt: new Date(NOW.getTime() - HOUR_MS) });
    }
  };

  const seedAiActions = (trainerId, count) => {
    for (let index = 0; index < count; index += 1) {
      world.insert('aiUsageEvent', { trainerId, studentId: null, action: 'chat', billingMonth: '2027-01', createdAt: NOW });
    }
  };

  const flagOffPlanForMe = async (trainerId) => {
    setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
    const plan = await buildPlatformPlanForMe(world.prisma, trainerId);
    enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
    return plan;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('buildPlatformPlanForMe (/me platformPlan)', () => {
    it('should answer billingEnabled true for an admin trainer', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: { tier: BETA } });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.billingEnabled).toBe(true);
    });

    it('should answer billingEnabled false for a trainer who is not an admin', async () => {
      const { trainerId } = seedPlainTrainer(world, { subscription: { tier: BETA } });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.billingEnabled).toBe(false);
    });

    it('should answer a non-admin trainer exactly what platform billing off answers', async () => {
      const { trainerId } = seedPlainTrainer(world, { subscription: PAID_PRO_PLAN });
      seedPaidPayment(trainerId);
      const flagOffPlan = await flagOffPlanForMe(trainerId);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan).toEqual(flagOffPlan);
    });

    it('should offer the 7-day guarantee of a fresh payment to an admin trainer, as with billing on', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: PAID_PRO_PLAN });
      seedPaidPayment(trainerId);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.guarantee.eligible).toBe(true);
    });

    it('should decide by the roles stored for the user, answering each trainer of the same mode by their own roles', async () => {
      const admin = seedAdminTrainer(world, { subscription: { tier: BETA } });
      const plain = seedPlainTrainer(world, { subscription: { tier: BETA } });

      const [adminPlan, plainPlan] = await Promise.all([
        buildPlatformPlanForMe(world.prisma, admin.trainerId),
        buildPlatformPlanForMe(world.prisma, plain.trainerId),
      ]);

      expect([adminPlan.billingEnabled, plainPlan.billingEnabled]).toEqual([true, false]);
    });
  });

  describe('getTrainerPlan on a plan past due beyond the grace period', () => {
    it('should downgrade a non-admin trainer to FREE on read, as with billing off', async () => {
      const { trainerId } = seedPlainTrainer(world, { subscription: LONG_PAST_DUE_PLAN });
      seedStudents(trainerId, STUDENTS_OVER_FREE_CAP);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: FREE, status: ACTIVE });
      expect(storedSubscription(trainerId)).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });

    it('should leave an admin trainer past due for the billing job, as with billing on', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: LONG_PAST_DUE_PLAN });
      seedStudents(trainerId, STUDENTS_OVER_FREE_CAP);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: PRO, status: PAST_DUE });
      expect(storedSubscription(trainerId)).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
    });
  });

  describe('assertCanUseAi (iArnold limits)', () => {
    it('should let a non-admin BETA trainer past the trial message cap and the plan caps, as with billing off', async () => {
      const { trainerId } = seedPlainTrainer(world, { subscription: { tier: BETA, status: ACTIVE } });
      seedMessagesToday(trainerId, MESSAGES_OVER_TRIAL_CAP);
      seedAiActions(trainerId, AI_ACTIONS_OVER_ANY_CAP);

      await expect(assertCanUseAi(world.prisma, trainerId, null, { recordMessage: true })).resolves.toBeUndefined();
    });

    it('should refuse an admin trainer on trial past the daily message cap', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: TRIAL_PLAN });
      seedMessagesToday(trainerId, MESSAGES_OVER_TRIAL_CAP);

      await expect(assertCanUseAi(world.prisma, trainerId, null, { recordMessage: true })).rejects.toMatchObject({
        httpStatus: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.status,
        error: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.code,
        messageCode: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.messageCode,
      });
    });
  });
});
