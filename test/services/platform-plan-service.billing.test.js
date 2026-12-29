import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import {
  PLAN_LIMITS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  getBillingMonth,
} from '../../src/constants/platform-plan.js';
import * as planService from '../../src/services/platform-plan-service.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  LIST_PRICES,
  TRIAL_DAYS,
  activeStudentIds,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const {
  assertCanCreateChallenge,
  assertCanUseAi,
  assertCanUseBranding,
  assertStudentCap,
  buildPlatformPlanForMe,
  enforceStudentCapAfterDowngrade,
  getPlanCatalog,
  setActiveStudents,
} = planService;

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const FREE_CAP = 3;
const STARTER_CAP = 10;
const PRO_CAP = 50;
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const BAD_REQUEST = 400;
const CATALOG_TIERS = [STARTER, PRO, DIAMOND];
const ASAAS_SUBSCRIPTION_ID = 'sub_asaas_paid_1';
const STARTER_INSIDE_WINDOW = Object.freeze({
  tier: STARTER,
  stripeSubscriptionId: 'sub_stripe_starter_1',
  billingCycle: ASAAS_CYCLES.MONTHLY,
  priceAmount: LIST_PRICES.STARTER.monthly,
  founderEligibleUntil: new Date(NOW.getTime() + 5 * DAY_MS),
});

// Builds a date `days` before NOW (fractions allowed), used for link and workout timestamps.
function daysAgo(days) {
  return new Date(NOW.getTime() - days * DAY_MS);
}

// Matches the AppError built from a PLATFORM_PLAN_ERRORS definition.
function planError(definition) {
  return expect.objectContaining({
    error: definition.code,
    messageCode: definition.messageCode,
    httpStatus: definition.status,
  });
}

// Reads an ISO string or a Date as an epoch, so the tests accept either representation.
function epochOf(value) {
  return new Date(value).getTime();
}

// Finds one plan of the catalog by tier.
function planOf(catalog, tier) {
  return catalog.plans.find((plan) => plan.tier === tier);
}

describe('platform plan service with platform billing', () => {
  let world;
  let trainerId;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { key: 'a', subscription }));
    return trainerId;
  };

  const seedActiveStudents = (count, prefix = 'student') =>
    Array.from({ length: count }, (_, index) =>
      seedStudent(world, trainerId, `${prefix}-${String(index + 1).padStart(2, '0')}`, {
        lastWorkoutAt: daysAgo(index + 1),
        createdAt: daysAgo(100),
      }),
    );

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

  describe('enforceStudentCapAfterDowngrade', () => {
    it('should keep the students with the most recent workout, not the oldest links', async () => {
      seedPlan({ tier: FREE });
      seedStudent(world, trainerId, 'recent-old-link-1', { lastWorkoutAt: daysAgo(1), createdAt: daysAgo(300) });
      seedStudent(world, trainerId, 'recent-old-link-2', { lastWorkoutAt: daysAgo(2), createdAt: daysAgo(290) });
      seedStudent(world, trainerId, 'recent-old-link-3', { lastWorkoutAt: daysAgo(3), createdAt: daysAgo(280) });
      seedStudent(world, trainerId, 'stale-new-link-1', { lastWorkoutAt: daysAgo(60), createdAt: daysAgo(20) });
      seedStudent(world, trainerId, 'stale-new-link-2', { lastWorkoutAt: daysAgo(90), createdAt: daysAgo(10) });

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, trainerId)).toEqual(['recent-old-link-1', 'recent-old-link-2', 'recent-old-link-3']);
    });

    it('should block students who never trained before any student who did', async () => {
      seedPlan({ tier: FREE });
      seedStudent(world, trainerId, 'trained-long-ago-1', { lastWorkoutAt: daysAgo(200), createdAt: daysAgo(300) });
      seedStudent(world, trainerId, 'trained-long-ago-2', { lastWorkoutAt: daysAgo(210), createdAt: daysAgo(300) });
      seedStudent(world, trainerId, 'trained-long-ago-3', { lastWorkoutAt: daysAgo(220), createdAt: daysAgo(300) });
      seedStudent(world, trainerId, 'never-trained-new-link', { lastWorkoutAt: null, createdAt: daysAgo(1) });

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, trainerId)).toEqual(['trained-long-ago-1', 'trained-long-ago-2', 'trained-long-ago-3']);
    });

    it('should block exactly the excess over the cap', async () => {
      seedPlan({ tier: FREE });
      seedActiveStudents(FREE_CAP + 4);

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(world.rows('trainerStudent', { trainerId, activeOnPlan: false })).toHaveLength(4);
      expect(activeStudentIds(world, trainerId)).toEqual(['student-01', 'student-02', 'student-03']);
    });

    it('should keep every student active when the trainer is at the cap', async () => {
      seedPlan({ tier: FREE });
      seedActiveStudents(FREE_CAP);

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, trainerId)).toHaveLength(FREE_CAP);
    });

    it('should not reactivate students that were already blocked', async () => {
      seedPlan({ tier: FREE });
      seedActiveStudents(2);
      seedStudent(world, trainerId, 'blocked-but-recent', { activeOnPlan: false, lastWorkoutAt: daysAgo(0.1) });

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, trainerId)).toEqual(['student-01', 'student-02']);
    });

    it('should leave the students of another trainer untouched', async () => {
      seedPlan({ tier: FREE });
      seedActiveStudents(FREE_CAP + 1);
      const other = seedTrainer(world, { key: 'b', subscription: { tier: FREE } });
      for (let index = 0; index < FREE_CAP + 2; index += 1) seedStudent(world, other.trainerId, `other-${index}`);

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, other.trainerId)).toHaveLength(FREE_CAP + 2);
    });

    it('should keep the 10 most recently active students on STARTER', async () => {
      seedPlan({ tier: STARTER });
      const students = seedActiveStudents(STARTER_CAP + 2);

      await enforceStudentCapAfterDowngrade(world.prisma, trainerId);

      expect(activeStudentIds(world, trainerId)).toEqual(students.slice(0, STARTER_CAP));
    });
  });

  describe('STARTER limits', () => {
    beforeEach(() => {
      seedPlan({ tier: STARTER });
    });

    it('should accept a new student below 10 active students', async () => {
      seedActiveStudents(STARTER_CAP - 1);

      await expect(assertStudentCap(world.prisma, trainerId)).resolves.toBeUndefined();
    });

    it('should throw studentCapExceeded at 10 active students', async () => {
      seedActiveStudents(STARTER_CAP);

      await expect(assertStudentCap(world.prisma, trainerId)).rejects.toMatchObject({
        messageCode: PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode,
        httpStatus: PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.status,
        details: { current: STARTER_CAP, cap: STARTER_CAP },
      });
    });

    it('should allow an iArnold action below both STARTER caps', async () => {
      world.insert('aiUsageEvent', { trainerId, studentId: 'student-01', action: 'x', billingMonth: getBillingMonth(NOW) });

      await expect(assertCanUseAi(world.prisma, trainerId, 'student-01')).resolves.toBeUndefined();
    });

    it('should refuse the 4th iArnold action for the same student in the month', async () => {
      for (let index = 0; index < PLAN_LIMITS.STARTER.aiActionsPerStudent; index += 1) {
        world.insert('aiUsageEvent', { trainerId, studentId: 'student-01', action: 'x', billingMonth: getBillingMonth(NOW) });
      }

      await expect(assertCanUseAi(world.prisma, trainerId, 'student-01')).rejects.toMatchObject({
        messageCode: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.messageCode,
        httpStatus: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.status,
        details: expect.objectContaining({ scope: 'student', cap: 3 }),
      });
    });

    it('should refuse the 21st iArnold action of the trainer in the month', async () => {
      for (let index = 0; index < PLAN_LIMITS.STARTER.aiActionsTrainerCap; index += 1) {
        world.insert('aiUsageEvent', { trainerId, studentId: `student-${index}`, action: 'x', billingMonth: getBillingMonth(NOW) });
      }

      await expect(assertCanUseAi(world.prisma, trainerId, 'student-new')).rejects.toMatchObject({
        messageCode: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.messageCode,
        details: expect.objectContaining({ scope: 'trainer', cap: 20 }),
      });
    });

    it('should refuse branding on STARTER', async () => {
      await expect(assertCanUseBranding(world.prisma, trainerId)).rejects.toMatchObject(
        planError(PLATFORM_PLAN_ERRORS.BRANDING_NOT_AVAILABLE),
      );
    });

    it('should refuse championships on STARTER', async () => {
      await expect(assertCanCreateChallenge(world.prisma, trainerId)).rejects.toMatchObject(
        planError(PLATFORM_PLAN_ERRORS.CHAMPIONSHIPS_NOT_AVAILABLE),
      );
    });
  });

  describe('buildPlatformPlanForMe billing fields', () => {
    it('should report billingEnabled false and keep the existing fields when the flag is off', async () => {
      setBillingConfig({ enabled: false });
      seedPlan({ tier: BETA });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.billingEnabled).toBe(false);
      expect(plan).toMatchObject({
        tier: BETA,
        status: ACTIVE,
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        limits: { studentCap: null, aiActionsPerStudent: null, aiActionsTrainerCap: 1000, branding: true, championships: true },
        usage: { students: { active: 0, blocked: 0, cap: null }, aiActions: { total: 0, byStudent: [] } },
      });
    });

    it('should report billingEnabled true when the flag is on', async () => {
      seedPlan({ tier: FREE });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.billingEnabled).toBe(true);
    });

    it('should expose the trial end and DIAMOND limits for a TRIALING subscription', async () => {
      const trialEndsAt = new Date(NOW.getTime() + TRIAL_DAYS * DAY_MS);
      seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: DIAMOND, status: TRIALING, limits: { studentCap: null } });
      expect(epochOf(plan.trialEndsAt)).toBe(trialEndsAt.getTime());
    });

    it('should answer null for the billing fields of a trainer without a subscription row', async () => {
      seedPlan(null);

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan).toMatchObject({
        tier: FREE,
        billingCycle: null,
        priceAmount: null,
        trialEndsAt: null,
        betaEndsAt: null,
        pendingTier: null,
        paymentMethod: null,
      });
    });

    it('should return betaEndsAt for a BETA trainer when BETA_END_DATE is set', async () => {
      seedPlan({ tier: BETA });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(epochOf(plan.betaEndsAt)).toBe(BETA_END.getTime());
    });

    it('should return betaEndsAt null for a BETA trainer when BETA_END_DATE is not set', async () => {
      enableBilling({ betaEndDate: null });
      seedPlan({ tier: BETA });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.betaEndsAt).toBeNull();
    });

    it('should return betaEndsAt null for a tier other than BETA', async () => {
      seedPlan({ tier: PRO });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.betaEndsAt).toBeNull();
    });

    it('should mark a BETA trainer as founder-eligible at 40% until BETA_END_DATE + 30 days', async () => {
      seedPlan({ tier: BETA });

      const { founder } = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(founder).toMatchObject({ eligible: true, active: false, discountPercent: FOUNDER_DISCOUNT_PERCENT });
      expect(epochOf(founder.expiresAt)).toBe(FOUNDER_EXPIRY_AFTER_BETA.getTime());
    });

    it('should keep a former BETA trainer founder-eligible until founderEligibleUntil', async () => {
      const founderEligibleUntil = new Date(NOW.getTime() + 5 * DAY_MS);
      seedPlan({ tier: FREE, founderEligibleUntil });

      const { founder } = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(founder).toMatchObject({ eligible: true, active: false });
      expect(epochOf(founder.expiresAt)).toBe(founderEligibleUntil.getTime());
    });

    it('should answer founder.eligible false once founderEligibleUntil has passed', async () => {
      seedPlan({ tier: FREE, founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) });

      const { founder } = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(founder).toMatchObject({ eligible: false, active: false });
    });

    it('should answer no founder offer for a STARTER subscriber still inside the stored window', async () => {
      seedPlan(STARTER_INSIDE_WINDOW);

      const { founder } = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(founder).toEqual({ eligible: false, active: false, discountPercent: FOUNDER_DISCOUNT_PERCENT, expiresAt: null });
    });

    it('should end the founder offer when the past-due downgrade runs with billing off', async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      seedPlan({
        ...STARTER_INSIDE_WINDOW,
        tier: PRO,
        status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE,
        pastDueSince: daysAgo(30),
        stripeSubscriptionId: null,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        founderPricing: true,
      });

      const { tier, founder } = await buildPlatformPlanForMe(world.prisma, trainerId);
      const stored = await world.prisma.platformSubscription.findUnique({ where: { trainerId } });

      expect(tier).toBe(FREE);
      expect(founder).toMatchObject({ eligible: false, active: false, expiresAt: null });
      expect(stored).toMatchObject({ tier: FREE, founderEligibleUntil: null });
    });

    it('should answer founder.eligible false for a trainer who never was BETA', async () => {
      seedPlan({ tier: FREE });

      const { founder } = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(founder).toMatchObject({ eligible: false, active: false, discountPercent: FOUNDER_DISCOUNT_PERCENT });
    });

    it('should report an active founder price with its cycle and amount for a paying founder', async () => {
      seedPlan({
        tier: DIAMOND,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: ASAAS_CYCLES.YEARLY,
        priceAmount: FOUNDER_PRICES.DIAMOND.yearly,
        founderPricing: true,
      });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.founder).toMatchObject({ active: true, eligible: true });
      expect(plan.billingCycle).toBe(ASAAS_CYCLES.YEARLY);
      expect(plan.priceAmount).toBe(FOUNDER_PRICES.DIAMOND.yearly);
    });

    it('should expose the pending tier of a scheduled plan change', async () => {
      seedPlan({ tier: DIAMOND, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, pendingTier: PRO });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.pendingTier).toBe(PRO);
    });

    it('should take paymentMethod.billingType from the most recent payment of the subscription', async () => {
      seedPlan({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      const subscriptionId = world.row('platformSubscription', { trainerId }).id;
      world.insert('platformSubscriptionPayment', {
        subscriptionId,
        asaasPaymentId: 'pay_old',
        amount: LIST_PRICES.PRO.monthly,
        billingType: ASAAS_BILLING_TYPES.PIX,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        dueDate: daysAgo(35),
        createdAt: daysAgo(35),
      });
      world.insert('platformSubscriptionPayment', {
        subscriptionId,
        asaasPaymentId: 'pay_new',
        amount: LIST_PRICES.PRO.monthly,
        billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        dueDate: daysAgo(5),
        createdAt: daysAgo(5),
      });

      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.paymentMethod).toEqual({ billingType: ASAAS_BILLING_TYPES.CREDIT_CARD });
    });
  });

  describe('getPlanCatalog', () => {
    it('should list STARTER, PRO and DIAMOND in order with the trial length', async () => {
      seedPlan({ tier: FREE });

      const catalog = await getPlanCatalog(world.prisma, trainerId);

      expect(catalog.trialDays).toBe(TRIAL_DAYS);
      expect(catalog.plans.map((plan) => plan.tier)).toEqual(CATALOG_TIERS);
    });

    it.each(CATALOG_TIERS)('should price %s at list price for a trainer without founder eligibility', async (tier) => {
      seedPlan({ tier: FREE });

      const plan = planOf(await getPlanCatalog(world.prisma, trainerId), tier);

      expect(plan.founderApplied).toBe(false);
      expect(plan.monthly).toEqual({ listAmount: LIST_PRICES[tier].monthly, amount: LIST_PRICES[tier].monthly });
      expect(plan.yearly).toEqual({ listAmount: LIST_PRICES[tier].yearly, amount: LIST_PRICES[tier].yearly });
    });

    it.each(Object.keys(FOUNDER_PRICES))('should price %s at the founder price for a BETA trainer', async (tier) => {
      seedPlan({ tier: BETA });

      const plan = planOf(await getPlanCatalog(world.prisma, trainerId), tier);

      expect(plan.founderApplied).toBe(true);
      expect(plan.monthly.listAmount).toBe(LIST_PRICES[tier].monthly);
      expect(plan.monthly.amount).toBeCloseTo(FOUNDER_PRICES[tier].monthly, 2);
      expect(plan.yearly.listAmount).toBe(LIST_PRICES[tier].yearly);
      expect(plan.yearly.amount).toBeCloseTo(FOUNDER_PRICES[tier].yearly, 2);
    });

    it('should never discount STARTER, even for a founder-eligible trainer', async () => {
      seedPlan({ tier: BETA });

      const starter = planOf(await getPlanCatalog(world.prisma, trainerId), STARTER);

      expect(starter.founderApplied).toBe(false);
      expect(starter.monthly.amount).toBe(LIST_PRICES.STARTER.monthly);
      expect(starter.yearly.amount).toBe(LIST_PRICES.STARTER.yearly);
    });

    it.each(CATALOG_TIERS)('should price %s at list price for a STARTER subscriber still inside the stored window', async (tier) => {
      seedPlan(STARTER_INSIDE_WINDOW);

      const plan = planOf(await getPlanCatalog(world.prisma, trainerId), tier);

      expect(plan.founderApplied).toBe(false);
      expect(plan.monthly.amount).toBe(LIST_PRICES[tier].monthly);
      expect(plan.yearly.amount).toBe(LIST_PRICES[tier].yearly);
    });

    it('should keep founder prices in the catalog of a paying founder', async () => {
      seedPlan({ ...STARTER_INSIDE_WINDOW, tier: PRO, founderPricing: true, priceAmount: FOUNDER_PRICES.PRO.monthly });

      const diamond = planOf(await getPlanCatalog(world.prisma, trainerId), DIAMOND);

      expect(diamond.founderApplied).toBe(true);
      expect(diamond.monthly.amount).toBe(FOUNDER_PRICES.DIAMOND.monthly);
    });

    it('should go back to list prices once the founder eligibility has expired', async () => {
      seedPlan({ tier: FREE, founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) });

      const pro = planOf(await getPlanCatalog(world.prisma, trainerId), PRO);

      expect(pro.founderApplied).toBe(false);
      expect(pro.monthly.amount).toBe(LIST_PRICES.PRO.monthly);
    });

    it('should describe the limits of each plan with null for unlimited', async () => {
      seedPlan({ tier: FREE });

      const catalog = await getPlanCatalog(world.prisma, trainerId);

      expect(planOf(catalog, STARTER).limits).toEqual({ studentCap: STARTER_CAP, aiActionsPerStudent: 3, aiActionsTrainerCap: 20 });
      expect(planOf(catalog, PRO).limits).toEqual({ studentCap: PRO_CAP, aiActionsPerStudent: 5, aiActionsTrainerCap: null });
      expect(planOf(catalog, DIAMOND).limits).toEqual({ studentCap: null, aiActionsPerStudent: null, aiActionsTrainerCap: 1000 });
    });
  });

  describe('setActiveStudents', () => {
    let students;

    beforeEach(() => {
      seedPlan({ tier: FREE });
      students = seedActiveStudents(FREE_CAP);
      students.push(seedStudent(world, trainerId, 'student-04', { activeOnPlan: false }));
      students.push(seedStudent(world, trainerId, 'student-05', { activeOnPlan: false }));
    });

    it('should leave exactly the chosen students active', async () => {
      const chosen = ['student-01', 'student-04', 'student-05'];

      await setActiveStudents(world.prisma, trainerId, chosen);

      expect(activeStudentIds(world, trainerId)).toEqual(chosen);
    });

    it('should return the active and blocked counts and the cap', async () => {
      const result = await setActiveStudents(world.prisma, trainerId, ['student-01', 'student-04', 'student-05']);

      expect(result).toEqual({ active: FREE_CAP, blocked: 2, cap: FREE_CAP });
    });

    it('should accept fewer students than the cap', async () => {
      const result = await setActiveStudents(world.prisma, trainerId, ['student-02']);

      expect(result).toEqual({ active: 1, blocked: 4, cap: FREE_CAP });
      expect(activeStudentIds(world, trainerId)).toEqual(['student-02']);
    });

    it('should answer 400 activeStudentsOverCap for more ids than the cap', async () => {
      const overCap = students.slice(0, FREE_CAP + 1);

      await expect(setActiveStudents(world.prisma, trainerId, overCap)).rejects.toMatchObject(
        planError(PLATFORM_PLAN_ERRORS.ACTIVE_STUDENTS_OVER_CAP),
      );
    });

    it('should change nothing when the request is over the cap', async () => {
      const before = activeStudentIds(world, trainerId);

      await setActiveStudents(world.prisma, trainerId, students.slice(0, FREE_CAP + 1)).catch(() => {});

      expect(activeStudentIds(world, trainerId)).toEqual(before);
    });

    it('should answer a 400 validation error for an id that is not linked to the trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: { tier: FREE } });
      seedStudent(world, other.trainerId, 'foreign-student');

      await expect(setActiveStudents(world.prisma, trainerId, ['student-01', 'foreign-student'])).rejects.toMatchObject({
        httpStatus: BAD_REQUEST,
        error: VALIDATION_ERROR,
        messageCode: VALIDATION_MESSAGE_CODE,
      });
    });

    it('should change nothing when an id is not linked to the trainer', async () => {
      const before = activeStudentIds(world, trainerId);

      await setActiveStudents(world.prisma, trainerId, ['student-04', 'unknown-student']).catch(() => {});

      expect(activeStudentIds(world, trainerId)).toEqual(before);
    });

    it('should not touch the links of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: { tier: FREE } });
      seedStudent(world, other.trainerId, 'student-01-of-b');

      await setActiveStudents(world.prisma, trainerId, ['student-01']);

      expect(activeStudentIds(world, other.trainerId)).toEqual(['student-01-of-b']);
    });

    it('should answer cap null and accept every student on an unlimited plan', async () => {
      const diamond = seedTrainer(world, { key: 'd', subscription: { tier: DIAMOND } });
      const ids = Array.from({ length: PRO_CAP + 5 }, (_, index) =>
        seedStudent(world, diamond.trainerId, `diamond-student-${index}`, { activeOnPlan: false }),
      );

      const result = await setActiveStudents(world.prisma, diamond.trainerId, ids);

      expect(result).toEqual({ active: ids.length, blocked: 0, cap: null });
    });
  });
});
