import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { setupApp } from '../helpers/setup-app.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import {
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  TRIAL_DAYS,
  VALID_CPF,
  restoreBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { ADMIN_TRAINER_ROLES, PLAIN_TRAINER_ROLES, enableBillingForAdmins } from '../helpers/platform-billing-admins.js';

const { FREE, PRO, PLATINUM, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const ADMIN_USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const ADMIN_TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const PLAIN_USER_ID = '8e1a3c2d-7a1f-4b66-8a1f-1d2e3f4a5b6c';
const PLAIN_TRAINER_ID = '2c1e7cde-ccfe-4c3e-8c6e-bc9efcce5cfe';
const STUDENT_ID = 'a0000000-0000-4000-8000-000000000001';
const ASAAS_CUSTOMER_ID = 'cus_admins_route';
const ASAAS_SUBSCRIPTION_ID = 'sub_admins_route';
const FIRST_PAYMENT_ID = 'pay_admins_route_first';
const FIRST_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_admins_route_first';
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const NOT_FOUND = 'NOT_FOUND';
const NOT_FOUND_MESSAGE_CODE = 'resource.notFound';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const BILLING_ONLY_ROUTES = [
  ['GET', '/trainer/platform-plan/catalog', undefined],
  ['GET', '/trainer/platform-plan/payments', undefined],
  ['GET', `/trainer/platform-plan/change/preview?tier=${PLATINUM}`, undefined],
  ['PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_ID] }],
];
const YEARLY_PRO_CHECKOUT = Object.freeze({
  tier: PRO,
  billingType: ASAAS_BILLING_TYPES.PIX,
  billingCycle: YEARLY,
  cpfCnpj: VALID_CPF,
});

describe('platform plan routes with PLATFORM_BILLING_ENABLED=admins', () => {
  let app;
  let adminToken;
  let plainToken;

  const call = (method, url, payload, token) =>
    app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload === undefined ? {} : { payload }),
    });

  const seedTrainerUser = async ({ userId, trainerId, email, roles }) => {
    await prisma.user.create({ data: { id: userId, email, firstName: 'Bia', lastName: 'Teste', roles: [...roles] } });
    await prisma.trainer.create({ data: { id: trainerId, userId } });
  };

  const seedSubscription = (trainerId, data) => prisma.platformSubscription.create({ data: { trainerId, ...data } });

  const seedPaidPro = (trainerId) =>
    seedSubscription(trainerId, {
      tier: PRO,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: `${ASAAS_SUBSCRIPTION_ID}_${trainerId}`,
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      cpfCnpj: VALID_CPF,
      currentPeriodStart: new Date(Date.now() - 15 * DAY_MS),
      currentPeriodEnd: new Date(Date.now() + 15 * DAY_MS),
    });

  const seedOpenCheckout = (trainerId) =>
    seedSubscription(trainerId, {
      tier: FREE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: `${ASAAS_SUBSCRIPTION_ID}_${trainerId}`,
      checkoutPendingSince: new Date(Date.now() - DAY_MS),
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
    });

  const storedSubscription = (trainerId) => prisma.platformSubscription.findUnique({ where: { trainerId } });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    adminToken = app.jwt.sign({ sub: ADMIN_USER_ID, email: 'admin@example.com', roles: [...ADMIN_TRAINER_ROLES], status: UserStatus.ACTIVE });
    plainToken = app.jwt.sign({ sub: PLAIN_USER_ID, email: 'plain@example.com', roles: [...PLAIN_TRAINER_ROLES], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    for (const model of MODELS) await prisma[model].deleteMany();
    await seedTrainerUser({ userId: ADMIN_USER_ID, trainerId: ADMIN_TRAINER_ID, email: 'admin@example.com', roles: ADMIN_TRAINER_ROLES });
    await seedTrainerUser({ userId: PLAIN_USER_ID, trainerId: PLAIN_TRAINER_ID, email: 'plain@example.com', roles: PLAIN_TRAINER_ROLES });
    await prisma.trainerStudent.create({ data: { trainerId: PLAIN_TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true } });
    await prisma.trainerStudent.create({ data: { trainerId: ADMIN_TRAINER_ID, studentId: STUDENT_ID, activeOnPlan: true } });
    enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.getCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, invoiceUrl: FIRST_PAYMENT_URL });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
    asaasClient.createPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, invoiceUrl: FIRST_PAYMENT_URL });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [{ id: FIRST_PAYMENT_ID, invoiceUrl: FIRST_PAYMENT_URL }] });
    asaasClient.listPaymentsBySubscription.mockResolvedValue({ data: [] });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'iVBORw0KGgo', payload: '00020126580014br.gov.bcb.pix' });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('for a trainer who is not an admin (as with billing off)', () => {
    beforeEach(async () => {
      await seedSubscription(PLAIN_TRAINER_ID, { tier: BETA });
    });

    it('should answer GET /trainer/platform-plan with billingEnabled false', async () => {
      const res = await call('GET', '/trainer/platform-plan', undefined, plainToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: BETA, billingEnabled: false });
    });

    it.each(BILLING_ONLY_ROUTES)('should answer 404 resource.notFound for %s %s', async (method, url, payload) => {
      const res = await call(method, url, payload, plainToken);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: NOT_FOUND, messageCode: NOT_FOUND_MESSAGE_CODE, message: expect.any(String) });
    });

    it('should leave the students as they were when active-students is refused', async () => {
      await call('PUT', '/trainer/platform-plan/active-students', { studentIds: [] }, plainToken);

      const link = await prisma.trainerStudent.findFirst({ where: { trainerId: PLAIN_TRAINER_ID, studentId: STUDENT_ID } });
      expect(link.activeOnPlan).toBe(true);
    });

    it('should run the checkout as with billing off: monthly at the list price, whatever cycle was asked', async () => {
      await prisma.platformSubscription.update({ where: { trainerId: PLAIN_TRAINER_ID }, data: { tier: FREE } });

      await call('POST', '/trainer/platform-plan/checkout', YEARLY_PRO_CHECKOUT, plainToken);

      expect(asaasClient.createSubscription).toHaveBeenCalledOnce();
      expect(asaasClient.createSubscription.mock.calls[0][2]).toMatchObject({ cycle: MONTHLY, value: LIST_PRICES.PRO.monthly });
    });

    it('should change the tier at once, as with billing off', async () => {
      await prisma.platformSubscription.delete({ where: { trainerId: PLAIN_TRAINER_ID } });
      await seedPaidPro(PLAIN_TRAINER_ID);

      await call('POST', '/trainer/platform-plan/change', { tier: PLATINUM }, plainToken);

      expect(await storedSubscription(PLAIN_TRAINER_ID)).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });

    it('should refuse to cancel an open checkout with 409 noPaidSubscription, as with billing off', async () => {
      await prisma.platformSubscription.delete({ where: { trainerId: PLAIN_TRAINER_ID } });
      await seedOpenCheckout(PLAIN_TRAINER_ID);

      const res = await call('POST', '/trainer/platform-plan/cancel', undefined, plainToken);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        error: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.code,
        messageCode: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.messageCode,
        message: expect.any(String),
      });
    });
  });

  describe('for an admin trainer (as with billing on)', () => {
    it('should answer GET /trainer/platform-plan with billingEnabled true', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: BETA });

      const res = await call('GET', '/trainer/platform-plan', undefined, adminToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: BETA, billingEnabled: true });
    });

    it('should answer the catalog with the trial length and the paid plans', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/catalog', undefined, adminToken);

      expect(res.statusCode).toBe(200);
      expect(res.json().trialDays).toBe(TRIAL_DAYS);
      expect(res.json().plans.map((plan) => plan.tier)).toContain(PRO);
    });

    it('should answer the payments list', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/payments', undefined, adminToken);

      expect(res.statusCode).toBe(200);
    });

    it('should set the active students', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: FREE });

      const res = await call('PUT', '/trainer/platform-plan/active-students', { studentIds: [STUDENT_ID] }, adminToken);

      expect(res.statusCode).toBe(200);
    });

    it('should create the Asaas subscription with the billing terms: the cycle asked, its price and the cpfCnpj', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: FREE });

      const res = await call('POST', '/trainer/platform-plan/checkout', YEARLY_PRO_CHECKOUT, adminToken);

      expect(res.statusCode).toBe(200);
      expect(asaasClient.createSubscription.mock.calls[0][2]).toMatchObject({ cycle: YEARLY, value: LIST_PRICES.PRO.yearly });
      expect(asaasClient.createCustomer.mock.calls[0][2].cpfCnpj.replace(/\D/g, '')).toBe(VALID_CPF);
    });

    it('should answer the checkout with the cycle and the first charge date', async () => {
      await seedSubscription(ADMIN_TRAINER_ID, { tier: FREE });

      const res = await call('POST', '/trainer/platform-plan/checkout', YEARLY_PRO_CHECKOUT, adminToken);

      expect(res.json()).toMatchObject({ billingCycle: YEARLY, amount: LIST_PRICES.PRO.yearly });
      expect(res.json().firstChargeDate).toMatch(DATE_ONLY);
    });

    it('should schedule an upgrade as a pending tier with a prorated charge', async () => {
      await seedPaidPro(ADMIN_TRAINER_ID);

      const res = await call('POST', '/trainer/platform-plan/change', { tier: PLATINUM }, adminToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: PRO, pendingTier: PLATINUM });
    });

    it('should drop an open checkout on cancel, as with billing on', async () => {
      await seedOpenCheckout(ADMIN_TRAINER_ID);

      const res = await call('POST', '/trainer/platform-plan/cancel', undefined, adminToken);

      expect(res.statusCode).toBe(200);
      expect(await storedSubscription(ADMIN_TRAINER_ID)).toMatchObject({ asaasSubscriptionId: null, checkoutPendingSince: null });
    });

    it('should answer the change preview', async () => {
      await seedPaidPro(ADMIN_TRAINER_ID);

      const res = await call('GET', `/trainer/platform-plan/change/preview?tier=${PLATINUM}`, undefined, adminToken);

      expect(res.statusCode).toBe(200);
    });
  });
});
