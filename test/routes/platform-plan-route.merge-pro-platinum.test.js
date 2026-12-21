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
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import {
  changePlanSchema,
  checkoutSchema,
  getPlanCatalogSchema,
  previewPlanChangeSchema,
} from '../../api/schemas/platform-plan-route.schema.js';
import { setTrainerPlanSchema } from '../../api/schemas/admin-trainer-route.schema.js';
import { createBannerSchema } from '../../api/schemas/app-banner-route.schema.js';
import { BETA_END_DATE, VALID_CPF, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PIX } = ASAAS_BILLING_TYPES;
const { MONTHLY } = ASAAS_CYCLES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5c';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bee';
const ADMIN_USER_ID = '4e3a9eaf-eebf-4e5f-8e8f-de1bfeef7ebf';
const ASAAS_CUSTOMER_ID = 'cus_route_merge_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_route_merge_1';
const PAYMENT_ID = 'pay_route_merge_1';
const PRO_MONTHLY_PRICE = 79.9;
const PRO_STUDENT_CAP = 50;
const DAY_MS = 24 * 60 * 60 * 1000;
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const INVALID_TIER = Object.freeze({ error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier' });

describe('platform-plan-route.js and admin-trainer-route.js after Pro and Platinum merge into Pro', () => {
  describe('PLATINUM stays in every request and response enum (contract: enum values are never removed)', () => {
    it.each([
      ['the checkout body', () => checkoutSchema.body.properties.tier.enum],
      ['the change body', () => changePlanSchema.body.properties.tier.enum],
      ['the change preview query', () => previewPlanChangeSchema.querystring.properties.tier.enum],
      ['the change preview response', () => previewPlanChangeSchema.response[200].properties.tier.enum],
      ['the catalog response', () => getPlanCatalogSchema.response[200].properties.plans.items.properties.tier.enum],
      ['the admin plan grant body', () => setTrainerPlanSchema.body.properties.tier.enum],
      ['the banner plan targeting', () => createBannerSchema.body.properties.planTiers.items.enum],
    ])('should keep PLATINUM in %s', (_label, readEnum) => {
      expect(readEnum()).toContain(PLATINUM);
    });
  });

  describe('HTTP', () => {
    let app;
    let trainerToken;
    let adminToken;

    const call = (method, url, payload, token = trainerToken) =>
      app.inject({
        method,
        url,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(payload === undefined ? {} : { payload }),
      });

    const seedSubscription = (data = {}) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

    const seedPaidPro = () =>
      seedSubscription({
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: PRO_MONTHLY_PRICE,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: new Date(Date.now() - 15 * DAY_MS),
        currentPeriodEnd: new Date(Date.now() + 15 * DAY_MS),
      });

    const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

    const expectInvalidTier = (res) => {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ ...INVALID_TIER, message: expect.any(String) });
    };

    beforeAll(async () => {
      app = await setupApp();
      await app.ready();
      trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer.merge@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
      adminToken = app.jwt.sign({ sub: ADMIN_USER_ID, email: 'admin.merge@example.com', roles: [Roles.ADMIN], status: UserStatus.ACTIVE });
    });

    afterAll(async () => {
      if (app) await app.close();
    });

    beforeEach(async () => {
      for (const model of MODELS) await prisma[model].deleteMany();
      await prisma.user.create({
        data: { id: USER_ID, email: 'trainer.merge@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
      });
      await prisma.user.create({
        data: { id: ADMIN_USER_ID, email: 'admin.merge@example.com', firstName: 'Ana', lastName: 'Admin', roles: [Roles.ADMIN] },
      });
      await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
      enableBilling({ betaEndDate: BETA_END_DATE });
      asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
      asaasClient.getCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
      asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
      asaasClient.createSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
      asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
      asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: PIX });
      asaasClient.createPayment.mockResolvedValue({ id: PAYMENT_ID, invoiceUrl: null });
      asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
      asaasClient.listPaymentsBySubscription.mockResolvedValue({ data: [] });
      asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'qr', payload: 'pix' });
    });

    afterEach(() => {
      restoreBillingConfig();
    });

    it('GET /trainer/platform-plan/catalog should list STARTER, PRO and DIAMOND only', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('GET', '/trainer/platform-plan/catalog');

      expect(res.statusCode).toBe(200);
      expect(res.json().plans.map((plan) => plan.tier)).toEqual([STARTER, PRO, DIAMOND]);
    });

    it('POST /trainer/platform-plan/checkout should refuse PLATINUM with 400 platformPlan.invalidTier, not a validation error', async () => {
      await seedSubscription({ tier: FREE });

      const res = await call('POST', '/trainer/platform-plan/checkout', { tier: PLATINUM, billingType: PIX, cpfCnpj: VALID_CPF });

      expectInvalidTier(res);
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
    });

    it('POST /trainer/platform-plan/change should refuse PLATINUM with 400 platformPlan.invalidTier and keep the plan', async () => {
      await seedPaidPro();

      const res = await call('POST', '/trainer/platform-plan/change', { tier: PLATINUM });

      expectInvalidTier(res);
      expect(asaasClient.createPayment).not.toHaveBeenCalled();
      expect(await storedSubscription()).toMatchObject({ tier: PRO });
    });

    it('GET /trainer/platform-plan/change/preview should refuse PLATINUM with 400 platformPlan.invalidTier', async () => {
      await seedPaidPro();

      const res = await call('GET', `/trainer/platform-plan/change/preview?tier=${PLATINUM}`);

      expectInvalidTier(res);
    });

    it('PATCH /admin/trainers/:trainerId/platform-plan should accept PLATINUM and store and answer PRO', async () => {
      await seedSubscription({ tier: FREE, status: ACTIVE });

      const res = await call('PATCH', `/admin/trainers/${TRAINER_ID}/platform-plan`, { tier: PLATINUM }, adminToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ trainerId: TRAINER_ID, previousTier: FREE, tier: PRO, changed: true, studentCap: PRO_STUDENT_CAP });
      expect(await storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE });
    });
  });
});
