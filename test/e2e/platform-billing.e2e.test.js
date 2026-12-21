import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { authHeader, createStudent, createTrainer, linkStudent } from '../helpers/billing-fixtures.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import {
  BETA_END_DATE,
  DAY_MS,
  INVALID_CPF_CHECK_DIGITS,
  LIST_PRICES,
  TRIAL_DAYS,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { PIX, CREDIT_CARD } = ASAAS_BILLING_TYPES;
const PLAN_URL = '/trainer/platform-plan';
const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const CATALOG_URL = '/trainer/platform-plan/catalog';
const PAYMENTS_URL = '/trainer/platform-plan/payments';
const ACTIVE_STUDENTS_URL = '/trainer/platform-plan/active-students';
const BECOME_TRAINER_URL = '/become-trainer';
const ASAAS_CUSTOMER_ID = 'cus_e2e_billing_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_e2e_billing_1';
const FIRST_PAYMENT_ID = 'pay_e2e_first_1';
const FIRST_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_e2e_first_1';
const PIX_QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUgAA';
const PIX_COPY_PASTE = '00020126580014br.gov.bcb.pix0136e2e';
const FREE_CAP = 3;
const LINKED_STUDENTS = 5;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const UNKNOWN_STUDENT_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';

e2eDescribe('e2e: platform billing', () => {
  let app;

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
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    enableBilling({ betaEndDate: BETA_END_DATE });
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.getCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [{ id: FIRST_PAYMENT_ID, invoiceUrl: FIRST_PAYMENT_URL }] });
    asaasClient.listPaymentsBySubscription.mockResolvedValue({ data: [] });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: PIX_QR_IMAGE, payload: PIX_COPY_PASTE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('new trainer with the flag on', () => {
    it('should create an ACTIVE FREE subscription with no trial and no Asaas link, not a DIAMOND trial', async () => {
      const { trainerId } = await createTrainer(app);

      expect(await subscriptionOf(trainerId)).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        trialEndsAt: null,
        asaasSubscriptionId: null,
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
    it('should create a YEARLY Asaas subscription for a customer with cpfCnpj and answer the first-payment link', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingType: PIX, billingCycle: YEARLY, cpfCnpj: VALID_CPF });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        checkoutUrl: FIRST_PAYMENT_URL,
        qrCode: PIX_QR_IMAGE,
        pixCopyPaste: PIX_COPY_PASTE,
        amount: LIST_PRICES.PRO.yearly,
        billingCycle: YEARLY,
        subscriptionId: ASAAS_SUBSCRIPTION_ID,
      });
      expect(res.json().firstChargeDate).toMatch(DATE_ONLY);
      expect(res.json().dueDate).toMatch(DATE_ONLY);
      expect(asaasClient.createCustomer.mock.calls[0][2].cpfCnpj.replace(/\D/g, '')).toBe(VALID_CPF);
      expect(asaasClient.createSubscription.mock.calls[0][2]).toMatchObject({
        customer: ASAAS_CUSTOMER_ID,
        billingType: PIX,
        cycle: YEARLY,
        value: LIST_PRICES.PRO.yearly,
      });
      expect(asaasClient.createSubscription.mock.calls[0][2]).not.toHaveProperty('discount');
    });

    it('should store the cycle, the price and the cpfCnpj and keep a running trial until the payment is confirmed', async () => {
      const { trainerId, accessToken } = await createTrainer(app);
      await setSubscription(trainerId, { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(Date.now() + TRIAL_DAYS * DAY_MS) });

      await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingType: PIX, billingCycle: YEARLY, cpfCnpj: VALID_CPF });

      const subscription = await subscriptionOf(trainerId);
      expect(subscription).toMatchObject({
        tier: DIAMOND,
        status: TRIALING,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: YEARLY,
        founderPricing: false,
      });
      expect(Number(subscription.priceAmount)).toBe(LIST_PRICES.PRO.yearly);
      expect(subscription.cpfCnpj.replace(/\D/g, '')).toBe(VALID_CPF);
    });

    it('should keep a new trainer on FREE until the payment is confirmed', async () => {
      const { trainerId, accessToken } = await createTrainer(app);

      await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingType: PIX, billingCycle: YEARLY, cpfCnpj: VALID_CPF });

      expect(await subscriptionOf(trainerId)).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        trialEndsAt: null,
      });
    });

    it('should default to MONTHLY and return only the invoice link for a credit card', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: STARTER, billingType: CREDIT_CARD, cpfCnpj: VALID_CPF });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        checkoutUrl: FIRST_PAYMENT_URL,
        qrCode: null,
        pixCopyPaste: null,
        billingCycle: MONTHLY,
        amount: LIST_PRICES.STARTER.monthly,
      });
    });

    it.each([
      ['invalid', { cpfCnpj: INVALID_CPF_CHECK_DIGITS }],
      ['missing', {}],
    ])('should answer 400 platformPlan.invalidTaxId when the cpfCnpj is %s', async (_label, taxId) => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingType: PIX, ...taxId });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: 'platformPlan.invalidTaxId',
        message: expect.any(String),
      });
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
    });

    it('should answer a 400 validation error for an unknown billingCycle', async () => {
      const { accessToken } = await createTrainer(app);

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: PRO, billingType: PIX, billingCycle: 'WEEKLY', cpfCnpj: VALID_CPF });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('should answer 409 platformPlan.checkoutAlreadyActive for a trainer with a paid subscription', async () => {
      const { trainerId, accessToken } = await createTrainer(app);
      await setSubscription(trainerId, {
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: 'sub_e2e_paid_already',
        checkoutPendingSince: null,
        cpfCnpj: VALID_CPF,
      });

      const res = await call('POST', CHECKOUT_URL, accessToken, { tier: DIAMOND, billingType: PIX });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: 'platformPlan.checkoutAlreadyActive',
        message: expect.any(String),
      });
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
    });

    it('should answer 401 without a token', async () => {
      const res = await call('POST', CHECKOUT_URL, null, { tier: PRO, billingType: PIX, cpfCnpj: VALID_CPF });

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
