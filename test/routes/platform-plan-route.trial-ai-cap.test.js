import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TRIAL_TIER,
  getBillingMonth,
} from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const STUDENT_ID = 'a0000000-0000-4000-8000-000000000001';
const OTHER_STUDENT_ID = 'a0000000-0000-4000-8000-000000000002';
const PLAN_URL = '/trainer/platform-plan';
const CATALOG_URL = '/trainer/platform-plan/catalog';
const ME_URL = '/me';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const AI_ACTION = 'update_exercise';

const TRIAL_PER_STUDENT_CAP = 3;
const TRIAL_TRAINER_CAP = 20;
const DIAMOND_TRAINER_CAP = 1000;
const PRO_PER_STUDENT_CAP = 3;
const ACTIONS_IN_EARLIER_MONTH = 2;
const ACTIONS_IN_CURRENT_MONTH = 1;
const ACTIONS_IN_WHOLE_TRIAL = ACTIONS_IN_EARLIER_MONTH + ACTIONS_IN_CURRENT_MONTH;
const DAYS_SURELY_IN_AN_EARLIER_MONTH = 31;
const DIAMOND_LIKE_SUBSCRIPTIONS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE }],
  ['a BETA', { tier: BETA, status: ACTIVE }],
];

// Billing month before the current one, standing for the month in which a trial that crosses a month boundary began.
function earlierBillingMonth() {
  return getBillingMonth(new Date(Date.now() - DAYS_SURELY_IN_AN_EARLIER_MONTH * DAY_MS));
}

// Subscription data of a trainer on the free trial.
function trialSubscription() {
  return { tier: TRIAL_TIER, status: TRIALING, trialEndsAt: new Date(Date.now() + TRIAL_DAYS * DAY_MS) };
}

describe('iArnold allowance of the free trial in the plan payloads', () => {
  let app;
  let trainerToken;

  const get = (url) => app.inject({ method: 'GET', url, headers: { authorization: `Bearer ${trainerToken}` } });

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedAiActions = async (count, billingMonth, studentId = STUDENT_ID) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiUsageEvent.create({ data: { trainerId: TRAINER_ID, studentId, action: AI_ACTION, billingMonth } });
    }
  };

  const seedActionsOverTwoMonths = async () => {
    await seedAiActions(ACTIONS_IN_EARLIER_MONTH, earlierBillingMonth());
    await seedAiActions(ACTIONS_IN_CURRENT_MONTH, getBillingMonth());
  };

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('GET /trainer/platform-plan while TRIALING', () => {
    beforeEach(async () => {
      await seedSubscription(trialSubscription());
    });

    it('should answer 200 with the trial tier and status', async () => {
      const res = await get(PLAN_URL);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: TRIAL_TIER, status: TRIALING });
    });

    it('should report the trial AI caps next to the other DIAMOND limits', async () => {
      const res = await get(PLAN_URL);

      expect(res.json().limits).toEqual({
        studentCap: null,
        aiActionsPerStudent: TRIAL_PER_STUDENT_CAP,
        aiActionsTrainerCap: TRIAL_TRAINER_CAP,
        branding: true,
        championships: true,
      });
    });

    it('should report the trial trainer cap as the cap of the AI usage', async () => {
      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.cap).toBe(TRIAL_TRAINER_CAP);
    });

    it('should report the trial per-student cap on every student of the AI usage', async () => {
      await seedAiActions(1, getBillingMonth(), STUDENT_ID);
      await seedAiActions(1, getBillingMonth(), OTHER_STUDENT_ID);

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.byStudent.map((row) => row.cap)).toEqual([TRIAL_PER_STUDENT_CAP, TRIAL_PER_STUDENT_CAP]);
    });

    it('should report the AI actions of the whole trial as used, not only the current billing month', async () => {
      await seedActionsOverTwoMonths();

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.total).toBe(ACTIONS_IN_WHOLE_TRIAL);
    });

    it('should report the per-student AI actions of the whole trial', async () => {
      await seedActionsOverTwoMonths();

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.byStudent).toEqual([
        { studentId: STUDENT_ID, actions: ACTIONS_IN_WHOLE_TRIAL, cap: TRIAL_PER_STUDENT_CAP },
      ]);
    });

    it('should keep the student usage cap unlimited', async () => {
      const res = await get(PLAN_URL);

      expect(res.json().usage.students.cap).toBeNull();
    });

    it('should keep showing the full DIAMOND limits in the plan catalog', async () => {
      const res = await get(CATALOG_URL);

      const diamond = res.json().plans.find((plan) => plan.tier === DIAMOND);
      expect(diamond.limits).toEqual({ studentCap: null, aiActionsPerStudent: null, aiActionsTrainerCap: DIAMOND_TRAINER_CAP });
    });
  });

  describe('GET /me while TRIALING', () => {
    beforeEach(async () => {
      await seedSubscription(trialSubscription());
    });

    it('should report the trial AI caps in platformPlan.limits', async () => {
      const res = await get(ME_URL);

      expect(res.statusCode).toBe(200);
      expect(res.json().platformPlan.limits).toMatchObject({
        studentCap: null,
        aiActionsPerStudent: TRIAL_PER_STUDENT_CAP,
        aiActionsTrainerCap: TRIAL_TRAINER_CAP,
      });
    });

    it('should report the AI actions of the whole trial in platformPlan.usage', async () => {
      await seedActionsOverTwoMonths();

      const res = await get(ME_URL);

      expect(res.json().platformPlan.usage.aiActions.total).toBe(ACTIONS_IN_WHOLE_TRIAL);
    });
  });

  describe.each(DIAMOND_LIKE_SUBSCRIPTIONS)('GET /trainer/platform-plan for %s trainer', (_label, subscription) => {
    beforeEach(async () => {
      await seedSubscription(subscription);
    });

    it('should keep the DIAMOND AI limits', async () => {
      const res = await get(PLAN_URL);

      expect(res.json().limits).toMatchObject({ aiActionsPerStudent: null, aiActionsTrainerCap: DIAMOND_TRAINER_CAP });
    });

    it('should keep the DIAMOND caps on the AI usage', async () => {
      await seedAiActions(1, getBillingMonth());

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions).toMatchObject({ cap: DIAMOND_TRAINER_CAP, byStudent: [{ studentId: STUDENT_ID, cap: null }] });
    });

    it('should report only the AI actions of the current billing month as used', async () => {
      await seedActionsOverTwoMonths();

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.total).toBe(ACTIONS_IN_CURRENT_MONTH);
    });
  });

  describe('GET /trainer/platform-plan for a trainer who subscribed during the trial', () => {
    beforeEach(async () => {
      await seedSubscription({ ...trialSubscription(), tier: PRO, status: ACTIVE });
    });

    it('should report the AI limits of the paid tier', async () => {
      const res = await get(PLAN_URL);

      expect(res.json().limits).toMatchObject({ aiActionsPerStudent: PRO_PER_STUDENT_CAP, aiActionsTrainerCap: null });
    });

    it('should report only the AI actions of the current billing month as used', async () => {
      await seedActionsOverTwoMonths();

      const res = await get(PLAN_URL);

      expect(res.json().usage.aiActions.total).toBe(ACTIONS_IN_CURRENT_MONTH);
    });
  });
});
