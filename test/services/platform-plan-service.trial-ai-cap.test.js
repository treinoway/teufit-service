import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as planConstants from '../../src/constants/platform-plan.js';
import { EmailVerificationErrorCode, EmailVerificationMessageCode } from '../../src/constants/email-verification.js';
import {
  assertCanCreateChallenge,
  assertCanUseAi,
  assertCanUseBranding,
  assertStudentCap,
  buildPlatformPlanForMe,
  getPlanCatalog,
  getTrainerPlan,
} from '../../src/services/platform-plan-service.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  HOUR_MS,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { PLAN_LIMITS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER, getBillingMonth } =
  planConstants;
const { PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { AI_ACTIONS_EXCEEDED } = PLATFORM_PLAN_ERRORS;

const TRIAL_PER_STUDENT_CAP = 3;
const TRIAL_TRAINER_CAP = 20;
const DIAMOND_TRAINER_CAP = 1000;
const PRO_PER_STUDENT_CAP = 5;
const TRIAL_EFFECTIVE_LIMITS = Object.freeze({
  studentCap: Infinity,
  aiActionsPerStudent: TRIAL_PER_STUDENT_CAP,
  aiActionsTrainerCap: TRIAL_TRAINER_CAP,
  branding: true,
  championships: true,
  collaboratorCap: 5,
});
const SCOPE_STUDENT = 'student';
const SCOPE_TRAINER = 'trainer';

const NOW = new Date('2027-01-10T15:00:00.000Z');
const TRIAL_START = new Date('2026-12-30T15:00:00.000Z');
const TRIAL_END = new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS);
const CURRENT_MONTH = getBillingMonth(NOW);
const FIRST_TRIAL_MONTH = getBillingMonth(TRIAL_START);
const STUDENT_ID = 'student-main';
const OTHER_STUDENT_ID = 'student-other';
const STUDENTS_BEYOND_PAID_CAPS = 120;
const AI_ACTION = 'update_exercise';

const TRIAL_SUBSCRIPTION = Object.freeze({ tier: TRIAL_TIER, status: TRIALING, trialEndsAt: TRIAL_END, createdAt: TRIAL_START });
const PAID_DIAMOND_SUBSCRIPTION = Object.freeze({ tier: DIAMOND, status: ACTIVE, trialEndsAt: null });
const BETA_SUBSCRIPTION = Object.freeze({ tier: BETA, status: ACTIVE, trialEndsAt: null });
const SUBSCRIBED_DURING_TRIAL = Object.freeze({ tier: PRO, status: ACTIVE, trialEndsAt: TRIAL_END, createdAt: TRIAL_START });
const DIAMOND_LIKE_SUBSCRIPTIONS = [
  ['a paying DIAMOND', PAID_DIAMOND_SUBSCRIPTION],
  ['a BETA', BETA_SUBSCRIPTION],
];

// Moment inside the given billing month at which a seeded AI action happened (after the trial start, never after NOW).
function momentIn(billingMonth) {
  return billingMonth === CURRENT_MONTH ? new Date(NOW.getTime() - HOUR_MS) : new Date(TRIAL_START.getTime() + HOUR_MS);
}

// Matches the AI_ACTIONS_EXCEEDED AppError with the exact usage details of a reached cap.
function capReached(cap, scope) {
  return {
    error: AI_ACTIONS_EXCEEDED.code,
    messageCode: AI_ACTIONS_EXCEEDED.messageCode,
    httpStatus: AI_ACTIONS_EXCEEDED.status,
    details: { used: cap, remaining: 0, cap, scope },
  };
}

// Lists the `where` of every aiUsageEvent.count call the spy recorded.
function countFilters(countSpy) {
  return countSpy.mock.calls.map(([args]) => args.where);
}

describe('iArnold allowance of the free trial', () => {
  let world;
  let trainerId;
  let userId;

  const seedPlan = (subscription) => {
    ({ trainerId, userId } = seedTrainer(world, { key: 'a', subscription }));
    world.insert('account', { userId, verifiedAt: TRIAL_START });
  };

  const seedAiActions = (count, { studentId = STUDENT_ID, billingMonth = CURRENT_MONTH, ofTrainer = trainerId } = {}) => {
    for (let index = 0; index < count; index += 1) {
      world.insert('aiUsageEvent', {
        trainerId: ofTrainer,
        studentId: studentId ?? `student-${billingMonth}-${index}`,
        action: AI_ACTION,
        billingMonth,
        createdAt: momentIn(billingMonth),
      });
    }
  };

  const seedSpreadOverTwoMonths = (count, studentId) => {
    const inFirstMonth = Math.floor(count / 2);
    seedAiActions(inFirstMonth, { studentId, billingMonth: FIRST_TRIAL_MONTH });
    seedAiActions(count - inFirstMonth, { studentId, billingMonth: CURRENT_MONTH });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('trial constants', () => {
    it('should export TRIAL_AI_ACTIONS_PER_STUDENT as 3', () => {
      expect(planConstants.TRIAL_AI_ACTIONS_PER_STUDENT).toBe(TRIAL_PER_STUDENT_CAP);
    });

    it('should export TRIAL_AI_ACTIONS_TRAINER_CAP as 20', () => {
      expect(planConstants.TRIAL_AI_ACTIONS_TRAINER_CAP).toBe(TRIAL_TRAINER_CAP);
    });

    it('should keep the limits of the trial tier itself unchanged in PLAN_LIMITS', () => {
      expect(PLAN_LIMITS[TRIAL_TIER]).toEqual({ ...TRIAL_EFFECTIVE_LIMITS, aiActionsPerStudent: Infinity, aiActionsTrainerCap: DIAMOND_TRAINER_CAP });
    });
  });

  describe('getTrainerPlan', () => {
    it('should return the DIAMOND limits with the trial AI caps while TRIALING', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan.limits).toEqual(TRIAL_EFFECTIVE_LIMITS);
    });

    it('should keep reporting the trial tier and status while TRIALING', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: TRIAL_TIER, status: TRIALING });
    });

    it.each(DIAMOND_LIKE_SUBSCRIPTIONS)('should keep the full DIAMOND limits for %s trainer', async (_label, subscription) => {
      seedPlan(subscription);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan.limits).toEqual(PLAN_LIMITS.DIAMOND);
    });

    it('should return the limits of the paid tier once the trainer subscribed during the trial', async () => {
      seedPlan(SUBSCRIBED_DURING_TRIAL);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan.limits).toEqual(PLAN_LIMITS.PRO);
    });
  });

  describe('non-AI gates while TRIALING', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it('should keep the student cap unlimited', async () => {
      for (let index = 0; index < STUDENTS_BEYOND_PAID_CAPS; index += 1) {
        seedStudent(world, trainerId, `linked-${index}`, { activeOnPlan: true });
      }

      await expect(assertStudentCap(world.prisma, trainerId)).resolves.toBeUndefined();
    });

    it('should keep branding available', async () => {
      await expect(assertCanUseBranding(world.prisma, trainerId)).resolves.toBeUndefined();
    });

    it('should keep championships available', async () => {
      await expect(assertCanCreateChallenge(world.prisma, trainerId)).resolves.toBeUndefined();
    });
  });

  describe('assertCanUseAi while TRIALING', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it('should allow an action below both trial caps', async () => {
      seedAiActions(TRIAL_PER_STUDENT_CAP - 1);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should refuse the 4th action for the same student', async () => {
      seedAiActions(TRIAL_PER_STUDENT_CAP);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject(
        capReached(TRIAL_PER_STUDENT_CAP, SCOPE_STUDENT),
      );
    });

    it('should refuse the 4th action for a student whose 3 actions are spread over two billing months', async () => {
      seedSpreadOverTwoMonths(TRIAL_PER_STUDENT_CAP, STUDENT_ID);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject(
        capReached(TRIAL_PER_STUDENT_CAP, SCOPE_STUDENT),
      );
    });

    it('should still allow another student when one student reached the per-student cap', async () => {
      seedAiActions(TRIAL_PER_STUDENT_CAP);

      await expect(assertCanUseAi(world.prisma, trainerId, OTHER_STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should refuse the 21st action of the trainer in a single billing month', async () => {
      seedAiActions(TRIAL_TRAINER_CAP, { studentId: null });

      await expect(assertCanUseAi(world.prisma, trainerId, OTHER_STUDENT_ID)).rejects.toMatchObject(
        capReached(TRIAL_TRAINER_CAP, SCOPE_TRAINER),
      );
    });

    it('should refuse the 21st action when the 20 actions are spread over two billing months', async () => {
      seedSpreadOverTwoMonths(TRIAL_TRAINER_CAP, null);

      await expect(assertCanUseAi(world.prisma, trainerId, OTHER_STUDENT_ID)).rejects.toMatchObject(
        capReached(TRIAL_TRAINER_CAP, SCOPE_TRAINER),
      );
    });

    it('should refuse an action without a student once the trainer cap is reached', async () => {
      seedSpreadOverTwoMonths(TRIAL_TRAINER_CAP, null);

      await expect(assertCanUseAi(world.prisma, trainerId)).rejects.toMatchObject(capReached(TRIAL_TRAINER_CAP, SCOPE_TRAINER));
    });

    it('should allow the 20th action when 19 actions are spread over two billing months', async () => {
      seedSpreadOverTwoMonths(TRIAL_TRAINER_CAP - 1, null);

      await expect(assertCanUseAi(world.prisma, trainerId, OTHER_STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should not count the actions of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: TRIAL_SUBSCRIPTION });
      seedAiActions(TRIAL_TRAINER_CAP, { ofTrainer: other.trainerId });

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should count the per-student and the trainer usage without a billingMonth filter', async () => {
      const countSpy = vi.spyOn(world.prisma.aiUsageEvent, 'count');

      await assertCanUseAi(world.prisma, trainerId, STUDENT_ID);

      const filters = countFilters(countSpy);
      expect(filters).toEqual([
        expect.objectContaining({ trainerId, studentId: STUDENT_ID }),
        expect.objectContaining({ trainerId }),
      ]);
      expect(filters.filter((where) => 'billingMonth' in where)).toEqual([]);
    });

    it('should still require a verified email below the trial caps', async () => {
      await world.prisma.account.deleteMany();

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject({
        httpStatus: 403,
        error: EmailVerificationErrorCode.REQUIRED,
        messageCode: EmailVerificationMessageCode.REQUIRED,
      });
    });

    it('should answer the trial cap error before the email verification error', async () => {
      await world.prisma.account.deleteMany();
      seedSpreadOverTwoMonths(TRIAL_TRAINER_CAP, null);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject(
        capReached(TRIAL_TRAINER_CAP, SCOPE_TRAINER),
      );
    });
  });

  describe.each(DIAMOND_LIKE_SUBSCRIPTIONS)('assertCanUseAi for %s trainer', (_label, subscription) => {
    beforeEach(() => {
      seedPlan(subscription);
    });

    it('should allow more actions than both trial caps for one student', async () => {
      seedAiActions(TRIAL_TRAINER_CAP + 1);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should refuse the action after 1000 actions in the current billing month', async () => {
      seedAiActions(DIAMOND_TRAINER_CAP, { studentId: null });

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject(
        capReached(DIAMOND_TRAINER_CAP, SCOPE_TRAINER),
      );
    });

    it('should not count the actions of a previous billing month', async () => {
      seedAiActions(DIAMOND_TRAINER_CAP, { studentId: null, billingMonth: FIRST_TRIAL_MONTH });

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should count the trainer usage of the current billing month only', async () => {
      const countSpy = vi.spyOn(world.prisma.aiUsageEvent, 'count');

      await assertCanUseAi(world.prisma, trainerId, STUDENT_ID);

      expect(countFilters(countSpy)).toEqual([{ trainerId, billingMonth: CURRENT_MONTH }]);
    });
  });

  describe('assertCanUseAi for a trainer who subscribed during the trial', () => {
    beforeEach(() => {
      seedPlan(SUBSCRIBED_DURING_TRIAL);
    });

    it('should not count the actions a student used in a previous billing month', async () => {
      seedAiActions(PRO_PER_STUDENT_CAP, { billingMonth: FIRST_TRIAL_MONTH });

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should enforce the per-student cap of the paid tier in the current billing month', async () => {
      seedAiActions(PRO_PER_STUDENT_CAP);

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).rejects.toMatchObject(
        capReached(PRO_PER_STUDENT_CAP, SCOPE_STUDENT),
      );
    });

    it('should not apply the trial trainer cap', async () => {
      seedAiActions(TRIAL_TRAINER_CAP, { studentId: null });

      await expect(assertCanUseAi(world.prisma, trainerId, STUDENT_ID)).resolves.toBeUndefined();
    });

    it('should count the student usage with the billingMonth filter', async () => {
      const countSpy = vi.spyOn(world.prisma.aiUsageEvent, 'count');

      await assertCanUseAi(world.prisma, trainerId, STUDENT_ID);

      expect(countFilters(countSpy)).toEqual([{ trainerId, studentId: STUDENT_ID, billingMonth: CURRENT_MONTH }]);
    });
  });

  describe('buildPlatformPlanForMe', () => {
    it('should report the trial AI caps next to the other DIAMOND limits while TRIALING', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.limits).toEqual({ ...TRIAL_EFFECTIVE_LIMITS, studentCap: null });
    });

    it('should report the AI actions of the whole trial as used while TRIALING', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);
      seedSpreadOverTwoMonths(TRIAL_TRAINER_CAP, null);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.usage.aiActions.total).toBe(TRIAL_TRAINER_CAP);
    });

    it('should report the per-student AI actions of the whole trial while TRIALING', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);
      seedSpreadOverTwoMonths(TRIAL_PER_STUDENT_CAP, STUDENT_ID);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.usage.aiActions.byStudent).toEqual([{ studentId: STUDENT_ID, count: TRIAL_PER_STUDENT_CAP }]);
    });

    it.each(DIAMOND_LIKE_SUBSCRIPTIONS)('should keep the DIAMOND AI limits for %s trainer', async (_label, subscription) => {
      seedPlan(subscription);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.limits).toMatchObject({ aiActionsPerStudent: null, aiActionsTrainerCap: DIAMOND_TRAINER_CAP });
    });

    it.each(DIAMOND_LIKE_SUBSCRIPTIONS)('should report only the current billing month as used for %s trainer', async (_label, subscription) => {
      seedPlan(subscription);
      seedAiActions(2, { billingMonth: FIRST_TRIAL_MONTH });
      seedAiActions(1, { billingMonth: CURRENT_MONTH });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.usage.aiActions.total).toBe(1);
    });

    it('should report the paid tier limits and monthly usage once the trainer subscribed during the trial', async () => {
      seedPlan(SUBSCRIBED_DURING_TRIAL);
      seedAiActions(2, { billingMonth: FIRST_TRIAL_MONTH });
      seedAiActions(1, { billingMonth: CURRENT_MONTH });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan).toMatchObject({
        limits: { aiActionsPerStudent: PRO_PER_STUDENT_CAP, aiActionsTrainerCap: null },
        usage: { aiActions: { total: 1 } },
      });
    });
  });

  describe('getPlanCatalog', () => {
    it('should keep showing the full DIAMOND limits to a trainer on trial', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);

      const catalog = await getPlanCatalog(world.prisma, trainerId);

      const diamond = catalog.plans.find((plan) => plan.tier === DIAMOND);
      expect(diamond.limits).toEqual({ studentCap: null, aiActionsPerStudent: null, aiActionsTrainerCap: DIAMOND_TRAINER_CAP });
    });
  });
});
