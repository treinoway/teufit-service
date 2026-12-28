import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import {
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  LIST_PRICES,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const OTHER_TRAINER_ID = '2c1e7cde-ccfe-4c3e-8c6e-bc9efcce5cfe';
const STUDENT_USER_ID = '3d2f8def-ddaf-4d4f-9d7f-cd0afddf6daf';
const STUDENT_IDS = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
  'a0000000-0000-4000-8000-000000000004',
  'a0000000-0000-4000-8000-000000000005',
];
const FOREIGN_STUDENT_ID = 'b0000000-0000-4000-8000-000000000001';
const FREE_CAP = 3;
const ASAAS_SUBSCRIPTION_ID = 'sub_route_1';
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const NEW_ROUTES = [
  ['GET', '/trainer/platform-plan/catalog', undefined],
  ['GET', '/trainer/platform-plan/payments', undefined],
  ['PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_IDS[0]] }],
];

describe('platform plan routes with platform billing', () => {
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

  const seedSubscription = (data = {}) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedStudents = async (active = STUDENT_IDS.length) => {
    for (const [index, studentId] of STUDENT_IDS.entries()) {
      await prisma.trainerStudent.create({ data: { trainerId: TRAINER_ID, studentId, activeOnPlan: index < active } });
    }
  };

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
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('GET /trainer/platform-plan', () => {
    it('should return betaEndsAt and the founder offer for a BETA trainer', async () => {
      await seedSubscription({ tier: BETA });

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        tier: BETA,
        billingEnabled: true,
        betaEndsAt: BETA_END.toISOString(),
        founder: {
          eligible: true,
          active: false,
          discountPercent: FOUNDER_DISCOUNT_PERCENT,
          expiresAt: FOUNDER_EXPIRY_AFTER_BETA.toISOString(),
        },
      });
    });

    it('should return null for the billing fields that do not apply', async () => {
      await seedSubscription({ tier: BETA });

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.json()).toMatchObject({
        billingCycle: null,
        priceAmount: null,
        trialEndsAt: null,
        pendingTier: null,
        paymentMethod: null,
      });
    });

    it('should return trialEndsAt as an ISO string for a trainer on trial', async () => {
      const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * DAY_MS);
      await seedSubscription({ tier: DIAMOND, status: TRIALING, trialEndsAt });

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.json()).toMatchObject({ tier: DIAMOND, status: TRIALING, trialEndsAt: trialEndsAt.toISOString(), betaEndsAt: null });
    });

    it('should return the cycle, the price and the founder state of a paying founder', async () => {
      await seedSubscription({
        tier: DIAMOND,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: YEARLY,
        priceAmount: FOUNDER_PRICES.DIAMOND.yearly,
        founderPricing: true,
        pendingTier: PRO,
      });

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.json()).toMatchObject({
        billingCycle: YEARLY,
        priceAmount: FOUNDER_PRICES.DIAMOND.yearly,
        pendingTier: PRO,
        founder: { active: true, eligible: true },
      });
    });

    it('should keep the existing limits and usage fields', async () => {
      await seedSubscription({ tier: FREE });
      await seedStudents(2);

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.json()).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        cancelAtPeriodEnd: false,
        limits: { studentCap: FREE_CAP, branding: false, championships: false },
        usage: { students: { active: 2, cap: FREE_CAP }, aiActions: { total: 0 } },
      });
    });

    it('should return billingEnabled false when the flag is off', async () => {
      setBillingConfig({ enabled: false });
      await seedSubscription({ tier: BETA });

      const res = await call('GET', '/trainer/platform-plan');

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: BETA, status: ACTIVE, billingEnabled: false });
    });
  });

  describe('GET /trainer/platform-plan/catalog', () => {
    it('should return the trial length and the three paid plans in order', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/catalog');

      expect(res.statusCode).toBe(200);
      expect(res.json().trialDays).toBe(TRIAL_DAYS);
      expect(res.json().plans.map((plan) => plan.tier)).toEqual([STARTER, PRO, DIAMOND]);
    });

    it('should return list prices and limits for a trainer without the founder offer', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/catalog');

      expect(res.json().plans[0]).toEqual({
        tier: STARTER,
        founderApplied: false,
        monthly: { listAmount: LIST_PRICES.STARTER.monthly, amount: LIST_PRICES.STARTER.monthly },
        yearly: { listAmount: LIST_PRICES.STARTER.yearly, amount: LIST_PRICES.STARTER.yearly },
        limits: { studentCap: 10, aiActionsPerStudent: 3, aiActionsTrainerCap: 20 },
      });
    });

    it('should return founder prices next to the list prices for a BETA trainer', async () => {
      await seedSubscription({ tier: BETA });

      const res = await call('GET', '/trainer/platform-plan/catalog');

      const pro = res.json().plans.find((plan) => plan.tier === PRO);
      expect(pro.founderApplied).toBe(true);
      expect(pro.monthly.listAmount).toBe(LIST_PRICES.PRO.monthly);
      expect(pro.monthly.amount).toBeCloseTo(FOUNDER_PRICES.PRO.monthly, 2);
      expect(pro.yearly.amount).toBeCloseTo(FOUNDER_PRICES.PRO.yearly, 2);
    });

    it('should return null for the unlimited limits of DIAMOND', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/catalog');

      const diamond = res.json().plans.find((plan) => plan.tier === DIAMOND);
      expect(diamond.limits).toEqual({ studentCap: null, aiActionsPerStudent: null, aiActionsTrainerCap: 1000 });
    });
  });

  describe('PUT /trainer/platform-plan/active-students', () => {
    beforeEach(async () => {
      await seedSubscription({ tier: FREE });
      await seedStudents(FREE_CAP);
    });

    it('should make exactly the chosen students active and answer the counts', async () => {
      const chosen = [STUDENT_IDS[0], STUDENT_IDS[3], STUDENT_IDS[4]];

      const res = await call('PUT', '/trainer/platform-plan/active-students', { studentIds: chosen });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ active: FREE_CAP, blocked: 2, cap: FREE_CAP });
      expect(await activeIds()).toEqual(chosen);
    });

    it('should answer 400 activeStudentsOverCap in the unified error shape for more ids than the cap', async () => {
      const res = await call('PUT', '/trainer/platform-plan/active-students', { studentIds: STUDENT_IDS.slice(0, FREE_CAP + 1) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: 'platformPlan.activeStudentsOverCap',
        message: expect.any(String),
      });
    });

    it('should answer a 400 validation error for a student that is not linked to the trainer', async () => {
      await prisma.trainer.create({ data: { id: OTHER_TRAINER_ID, userId: STUDENT_USER_ID } });
      await prisma.trainerStudent.create({ data: { trainerId: OTHER_TRAINER_ID, studentId: FOREIGN_STUDENT_ID } });

      const res = await call('PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_IDS[0], FOREIGN_STUDENT_ID] });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it.each([
      ['a missing studentIds', {}],
      ['an id that is not a uuid', { studentIds: ['not-a-uuid'] }],
      ['studentIds that is not a list', { studentIds: { id: STUDENT_IDS[0] } }],
    ])('should answer a 400 validation error for %s', async (_label, payload) => {
      const res = await call('PUT', '/trainer/platform-plan/active-students', payload);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('should change nothing when the request is refused', async () => {
      await call('PUT', '/trainer/platform-plan/active-students', { studentIds: STUDENT_IDS });

      expect(await activeIds()).toEqual(STUDENT_IDS.slice(0, FREE_CAP));
    });
  });

  describe('POST /trainer/platform-plan/checkout', () => {
    it('should answer a 400 validation error for an unknown billingCycle', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('POST', '/trainer/platform-plan/checkout', { tier: PRO, billingCycle: 'WEEKLY' });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });
  });

  describe('GET /trainer/platform-plan/payments', () => {
    const olderDueDate = '2027-01-10';
    const newerDueDate = '2027-02-10';

    beforeEach(async () => {
      const subscription = await seedSubscription({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, billingCycle: MONTHLY });
      for (const [asaasPaymentId, dueDate, status] of [
        ['pay_route_older', olderDueDate, ASAAS_PAYMENT_STATUSES.CONFIRMED],
        ['pay_route_newer', newerDueDate, ASAAS_PAYMENT_STATUSES.PENDING],
      ]) {
        await prisma.platformSubscriptionPayment.create({
          data: {
            subscriptionId: subscription.id,
            asaasPaymentId,
            amount: LIST_PRICES.PRO.monthly,
            billingType: ASAAS_BILLING_TYPES.PIX,
            status,
            dueDate: new Date(`${dueDate}T00:00:00.000Z`),
            paidAt: status === ASAAS_PAYMENT_STATUSES.CONFIRMED ? new Date(`${dueDate}T10:00:00.000Z`) : null,
            createdAt: new Date(`${dueDate}T00:00:00.000Z`),
          },
        });
      }
    });

    it('should list the charges of the trainer, newest first, with date-only due dates', async () => {
      const res = await call('GET', '/trainer/platform-plan/payments');

      expect(res.statusCode).toBe(200);
      expect(res.json().payments.map((payment) => payment.dueDate)).toEqual([newerDueDate, olderDueDate]);
    });

    it('should describe each charge with the fields of the contract', async () => {
      const res = await call('GET', '/trainer/platform-plan/payments');

      const [newer, older] = res.json().payments;
      expect(newer).toMatchObject({
        id: expect.any(String),
        amount: LIST_PRICES.PRO.monthly,
        billingType: ASAAS_BILLING_TYPES.PIX,
        status: ASAAS_PAYMENT_STATUSES.PENDING,
        paidAt: null,
      });
      expect(older).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.CONFIRMED, paidAt: expect.any(String) });
      expect(newer).toHaveProperty('description');
      expect(newer).toHaveProperty('invoiceUrl');
    });

    it('should answer an empty list for a trainer who never paid', async () => {
      await prisma.platformSubscriptionPayment.deleteMany();

      const res = await call('GET', '/trainer/platform-plan/payments');

      expect(res.json()).toEqual({ payments: [] });
    });
  });

  describe('access control of the new routes', () => {
    it.each(NEW_ROUTES)('should answer 401 for %s %s without a token', async (method, url, payload) => {
      const res = await call(method, url, payload, null);

      expect(res.statusCode).toBe(401);
    });

    it.each(NEW_ROUTES)('should answer 403 for %s %s with a student token', async (method, url, payload) => {
      const res = await call(method, url, payload, studentToken);

      expect(res.statusCode).toBe(403);
    });
  });
});
