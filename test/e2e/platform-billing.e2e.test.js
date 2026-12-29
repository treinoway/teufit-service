import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from 'vitest';

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { authHeader, createStudent, createTrainer, linkStudent } from '../helpers/billing-fixtures.js';
import {
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import {
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { checkoutUrlOf, createStripeFake, priceIdOf, restoreStripeConfig, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const PLAN_URL = '/trainer/platform-plan';
const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const CATALOG_URL = '/trainer/platform-plan/catalog';
const PAYMENTS_URL = '/trainer/platform-plan/payments';
const ACTIVE_STUDENTS_URL = '/trainer/platform-plan/active-students';
const BECOME_TRAINER_URL = '/become-trainer';
const FREE_CAP = 3;
const LINKED_STUDENTS = 5;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const UNKNOWN_STUDENT_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';

e2eDescribe('e2e: platform billing', () => {
  let app;
  let stripe;

  const call = (method, url, accessToken, payload) =>
    app.inject({
      method,
      url,
      headers: accessToken ? authHeader(accessToken) : {},
      ...(payload === undefined ? {} : { payload }),
    });

  const subscriptionOf = (trainerId) => prisma.platformSubscription.findUnique({ where: { trainerId } });

  const setSubscription = (trainerId, data) =>
    prisma.platformSubscription.upsert({ where: { trainerId }, create: { trainerId, ...data }, update: data });

  const activeStudentIds = async (trainerId) =>
    (await prisma.trainerStudent.findMany({ where: { trainerId, activeOnPlan: true }, select: { studentId: true } }))
      .map((link) => link.studentId)
      .sort();

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    await cleanDatabase();
    enableBilling({ betaEndDate: BETA_END_DATE });
    stripe.reset();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('new trainer with the flag on', () => {
    it('should create an ACTIVE FREE subscription with no trial and no billing link, not a DIAMOND trial', async () => {
      const { trainerId } = await createTrainer(app);

      expect(await subscriptionOf(trainerId)).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        trialEndsAt: null,
        asaasSubscriptionId: null,
        stripeSubscriptionId: null,
      });
    });

    it('should expose the FREE plan in GET /trainer/platform-plan and in /me right after signup', async () => {
      const { accessToken } = await createTrainer(app);
      const expected = {
        tier: FREE,
        status: ACTIVE,
        billingEnabled: true,
        trialEndsAt: null,
        betaEndsAt: null,
        limits: { studentCap: FREE_CAP },
      };

      const planRes = await call('GET', PLAN_URL, accessToken);
      const meRes = await call('GET', '/me', accessToken);

      expect(planRes.statusCode).toBe(200);
      expect(planRes.json()).toMatchObject(expected);
      expect(meRes.json().platformPlan).toMatchObject(expected);
    });

    it('should not start a trial when the trainer calls /become-trainer again', async () => {
      const { trainerId, accessToken } = await createTrainer(app);

      const res = await call('PATCH', BECOME_TRAINER_URL, accessToken);

      expect(res.statusCode).toBe(200);
      expect(await subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE, trialEndsAt: null });
    });

    it('should leave a trial that already runs as it is when the trainer calls /become-trainer again', async () => {
      const { trainerId, accessToken } = await createTrainer(app);
      const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * DAY_MS);
      await setSubscription(trainerId, { tier: DIAMOND, status: TRIALING, trialEndsAt });

      const res = await call('PATCH', BECOME_TRAINER_URL, accessToken);

      expect(res.statusCode).toBe(200);
      expect(await subscriptionOf(trainerId)).toMatchObject({ tier: DIAMOND, status: TRIALING, trialEndsAt });
    });
  });

  describe('new trainer with the flag off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
    });

    it('should create an ACTIVE FREE subscription, not BETA', async () => {
      const { trainerId } = await createTrainer(app);

      expect(await subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE, trialEndsAt: null, asaasSubscriptionId: null });
    });

    it('should report billingEnabled false and the FREE plan fields', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('GET', PLAN_URL, accessToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        billingEnabled: false,
        cancelAtPeriodEnd: false,
        limits: { studentCap: FREE_CAP, branding: false, championships: false },
      });
    });
  });

  describe('POST /trainer/platform-plan/checkout', () => {
    const sessionParams = () => stripe.checkout.sessions.create.mock.calls[0][0];

    it('should open a YEARLY Stripe checkout at the list price and answer its URL', async () => {
      const { trainerId, accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingCycle: YEARLY });

      expect(res.statusCode).toBe(200);
      const { stripeCheckoutSessionId } = await subscriptionOf(trainerId);
      expect(res.json()).toMatchObject({ checkoutUrl: checkoutUrlOf(stripeCheckoutSessionId), amount: LIST_PRICES.PRO.yearly, billingCycle: YEARLY });
      expect(res.json().firstChargeDate).toMatch(DATE_ONLY);
      expect(sessionParams().line_items[0].price).toBe(priceIdOf(PRO, YEARLY));
    });

    it('should store the cycle and the price and keep a running trial until the checkout is paid', async () => {
      const { trainerId, accessToken } = await createTrainer(app);
      await setSubscription(trainerId, { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(Date.now() + TRIAL_DAYS * DAY_MS) });

      await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingCycle: YEARLY });

      const subscription = await subscriptionOf(trainerId);
      expect(subscription).toMatchObject({ tier: DIAMOND, status: TRIALING, billingCycle: YEARLY, founderPricing: false, stripeSubscriptionId: null });
      expect(subscription.stripeCheckoutSessionId).toEqual(expect.any(String));
      expect(Number(subscription.priceAmount)).toBe(LIST_PRICES.PRO.yearly);
    });

    it('should keep a new trainer on FREE until the checkout is paid', async () => {
      const { trainerId, accessToken } = await createTrainer(app);

      await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingCycle: YEARLY });

      expect(await subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE, stripeSubscriptionId: null, trialEndsAt: null });
    });

    it('should default to MONTHLY', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: STARTER });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ billingCycle: MONTHLY, amount: LIST_PRICES.STARTER.monthly });
    });

    it('should answer a 400 validation error for an unknown billingCycle', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingCycle: 'WEEKLY' });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('should answer 409 platformPlan.checkoutAlreadyActive for a trainer with a paid subscription', async () => {
      const { trainerId, accessToken } = await createTrainer(app);
      await setSubscription(trainerId, {
        tier: PRO,
        status: ACTIVE,
        stripeCustomerId: 'cus_e2e_paid_already',
        stripeSubscriptionId: 'sub_e2e_paid_already',
        checkoutPendingSince: null,
      });

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: DIAMOND });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: 'platformPlan.checkoutAlreadyActive',
        message: expect.any(String),
      });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('should answer 401 without a token', async () => {
      const res = await call('POST', CHECKOUT_URL, null, { tier: PRO });

      expect(res.statusCode).toBe(401);
    });
  });

  describe('PUT /trainer/platform-plan/active-students', () => {
    let trainer;
    let studentIds;

    beforeEach(async () => {
      trainer = await createTrainer(app);
      await setSubscription(trainer.trainerId, { tier: FREE, status: ACTIVE, trialEndsAt: null });
      studentIds = [];
      for (let index = 0; index < LINKED_STUDENTS; index += 1) {
        const student = await createStudent(app);
        await linkStudent(trainer.trainerId, student.userId);
        studentIds.push(student.userId);
      }
      await prisma.trainerStudent.updateMany({
        where: { trainerId: trainer.trainerId, studentId: { in: studentIds.slice(FREE_CAP) } },
        data: { activeOnPlan: false },
      });
    });

    it('should leave exactly the chosen students active and answer the counts', async () => {
      const chosen = [studentIds[0], studentIds[3], studentIds[4]];

      const res = await call('PUT', ACTIVE_STUDENTS_URL, trainer.accessToken, { studentIds: chosen });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ active: FREE_CAP, blocked: LINKED_STUDENTS - FREE_CAP, cap: FREE_CAP });
      expect(await activeStudentIds(trainer.trainerId)).toEqual([...chosen].sort());
    });

    it('should answer 400 platformPlan.activeStudentsOverCap above the cap and change nothing', async () => {
      const res = await call('PUT', ACTIVE_STUDENTS_URL, trainer.accessToken, { studentIds: studentIds.slice(0, FREE_CAP + 1) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: 'platformPlan.activeStudentsOverCap',
        message: expect.any(String),
      });
      expect(await activeStudentIds(trainer.trainerId)).toEqual(studentIds.slice(0, FREE_CAP).sort());
    });

    it('should answer a 400 validation error for a student that is not linked to the trainer', async () => {
      const res = await call('PUT', ACTIVE_STUDENTS_URL, trainer.accessToken, { studentIds: [studentIds[0], UNKNOWN_STUDENT_ID] });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('should answer a 400 validation error for an id that is not a uuid', async () => {
      const res = await call('PUT', ACTIVE_STUDENTS_URL, trainer.accessToken, { studentIds: ['not-a-uuid'] });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('should answer 401 without a token', async () => {
      const res = await call('PUT', ACTIVE_STUDENTS_URL, null, { studentIds: [studentIds[0]] });

      expect(res.statusCode).toBe(401);
    });

    it('should answer 403 for a student', async () => {
      const student = await createStudent(app);

      const res = await call('PUT', ACTIVE_STUDENTS_URL, student.accessToken, { studentIds: [studentIds[0]] });

      expect(res.statusCode).toBe(403);
    });
  });

  describe('GET /trainer/platform-plan/catalog', () => {
    it('should list the three paid plans in order with list prices for a trainer on trial', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('GET', CATALOG_URL, accessToken);

      expect(res.statusCode).toBe(200);
      expect(res.json().trialDays).toBe(TRIAL_DAYS);
      expect(res.json().plans.map((plan) => plan.tier)).toEqual([STARTER, PRO, DIAMOND]);
      expect(res.json().plans[1]).toMatchObject({
        founderApplied: false,
        monthly: { listAmount: LIST_PRICES.PRO.monthly, amount: LIST_PRICES.PRO.monthly },
        yearly: { listAmount: LIST_PRICES.PRO.yearly, amount: LIST_PRICES.PRO.yearly },
        limits: { studentCap: 50, aiActionsPerStudent: 5, aiActionsTrainerCap: null },
      });
    });
  });

  describe('GET /trainer/platform-plan/payments', () => {
    it('should answer an empty list for a trainer who never paid', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('GET', PAYMENTS_URL, accessToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ payments: [] });
    });
  });
});
