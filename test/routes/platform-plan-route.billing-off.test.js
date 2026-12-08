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
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, enableBilling, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { FREE } = PLATFORM_PLAN_TIERS;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const STUDENT_USER_ID = '3d2f8def-ddaf-4d4f-9d7f-cd0afddf6daf';
const STUDENT_IDS = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
  'a0000000-0000-4000-8000-000000000004',
];
const NOT_FOUND = 'NOT_FOUND';
const NOT_FOUND_MESSAGE_CODE = 'resource.notFound';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const BILLING_ONLY_ROUTES = [
  ['GET', '/trainer/platform-plan/catalog', undefined],
  ['GET', '/trainer/platform-plan/payments', undefined],
  ['PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_IDS[0]] }],
];

describe('platform-plan-route billing-only routes with PLATFORM_BILLING_ENABLED off', () => {
  let app;
  let trainerToken;
  let studentToken;

  const call = (method, url, payload, token = trainerToken) =>
    app.inject({
      method,
      url,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      ...(payload === undefined ? {} : { payload }),
    });

  const activeIds = async () =>
    (await prisma.trainerStudent.findMany({ where: { trainerId: TRAINER_ID, activeOnPlan: true } }))
      .map((link) => link.studentId)
      .sort();

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    studentToken = app.jwt.sign({ sub: STUDENT_USER_ID, email: 'student@example.com', roles: [Roles.STUDENT], status: UserStatus.ACTIVE });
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
    await prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, tier: FREE } });
    setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it.each(BILLING_ONLY_ROUTES)('should answer 404 resource.notFound for %s %s to a trainer', async (method, url, payload) => {
    const res = await call(method, url, payload);

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: NOT_FOUND, messageCode: NOT_FOUND_MESSAGE_CODE, message: expect.any(String) });
  });

  it.each(BILLING_ONLY_ROUTES)('should answer 401, not 404, for %s %s without a token', async (method, url, payload) => {
    const res = await call(method, url, payload, null);

    expect(res.statusCode).toBe(401);
  });

  it.each(BILLING_ONLY_ROUTES)('should answer 403, not 404, for %s %s with a student token', async (method, url, payload) => {
    const res = await call(method, url, payload, studentToken);

    expect(res.statusCode).toBe(403);
  });

  it('should change no student when active-students is refused', async () => {
    for (const studentId of STUDENT_IDS) {
      await prisma.trainerStudent.create({ data: { trainerId: TRAINER_ID, studentId, activeOnPlan: true } });
    }

    await call('PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_IDS[0]] });

    expect(await activeIds()).toEqual(STUDENT_IDS);
  });

  it('should keep answering the plan itself with billingEnabled false', async () => {
    const res = await call('GET', '/trainer/platform-plan');

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tier: FREE, billingEnabled: false });
  });

  it.each(BILLING_ONLY_ROUTES.filter(([method]) => method === 'GET'))(
    'should answer 200 for %s %s once the flag is on',
    async (method, url) => {
      enableBilling({ betaEndDate: BETA_END_DATE });

      const res = await call(method, url);

      expect(res.statusCode).toBe(200);
    },
  );
});
