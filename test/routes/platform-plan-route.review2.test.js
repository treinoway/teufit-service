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
import { PLAN_LIMITS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { BETA_END_DATE, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { FREE, DIAMOND } = PLATFORM_PLAN_TIERS;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const OTHER_TRAINER_ID = '2c1e7cde-ccfe-4c3e-8c6e-bc9efcce5cfe';
const STUDENT_IDS = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
  'a0000000-0000-4000-8000-000000000004',
  'a0000000-0000-4000-8000-000000000005',
];
const FOREIGN_BLOCKED_STUDENT_ID = 'b0000000-0000-4000-8000-000000000001';
const ACTIVE_STUDENTS = PLAN_LIMITS.FREE.studentCap;
const BLOCKED_STUDENTS = STUDENT_IDS.length - ACTIVE_STUDENTS;
const PLAN_URL = '/trainer/platform-plan';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const BILLING_FLAG_STATES = [
  ['on', true],
  ['off', false],
];

describe('GET /trainer/platform-plan usage.students.blocked (review round 2)', () => {
  let app;
  let trainerToken;

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: { authorization: `Bearer ${trainerToken}` } });

  const seedSubscription = (tier) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, tier } });

  const seedStudents = async (activeCount) => {
    for (const [index, studentId] of STUDENT_IDS.entries()) {
      await prisma.trainerStudent.create({ data: { trainerId: TRAINER_ID, studentId, activeOnPlan: index < activeCount } });
    }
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
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe.each(BILLING_FLAG_STATES)('with platform billing %s', (_label, enabled) => {
    beforeEach(() => {
      setBillingConfig({ enabled, betaEndDate: BETA_END_DATE });
    });

    it('should return the number of blocked students next to active and cap', async () => {
      await seedSubscription(FREE);
      await seedStudents(ACTIVE_STUDENTS);

      const res = await getPlan();

      expect(res.statusCode).toBe(200);
      expect(res.json().usage.students).toEqual({ active: ACTIVE_STUDENTS, blocked: BLOCKED_STUDENTS, cap: PLAN_LIMITS.FREE.studentCap });
    });

    it('should return blocked 0 when every student is active', async () => {
      await seedSubscription(DIAMOND);
      await seedStudents(STUDENT_IDS.length);

      const res = await getPlan();

      expect(res.json().usage.students).toEqual({ active: STUDENT_IDS.length, blocked: 0, cap: null });
    });

    it('should return blocked 0 for a trainer without students or subscription', async () => {
      const res = await getPlan();

      expect(res.json().usage.students).toEqual({ active: 0, blocked: 0, cap: PLAN_LIMITS.FREE.studentCap });
    });

    it('should not count the blocked students of another trainer', async () => {
      await seedSubscription(FREE);
      await seedStudents(ACTIVE_STUDENTS);
      await prisma.trainerStudent.create({
        data: { trainerId: OTHER_TRAINER_ID, studentId: FOREIGN_BLOCKED_STUDENT_ID, activeOnPlan: false },
      });

      const res = await getPlan();

      expect(res.json().usage.students.blocked).toBe(BLOCKED_STUDENTS);
    });

    it('should keep usage.students of /me.platformPlan as active, blocked and cap', async () => {
      await seedSubscription(FREE);
      await seedStudents(ACTIVE_STUDENTS);

      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan.usage.students).toEqual({ active: ACTIVE_STUDENTS, blocked: BLOCKED_STUDENTS, cap: PLAN_LIMITS.FREE.studentCap });
    });
  });
});
