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
import { BETA_END_DATE, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, stripeSubscription, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5c';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bee';
const ADMIN_USER_ID = '4e3a9eaf-eebf-4e5f-8e8f-de1bfeef7ebf';
const STRIPE_CUSTOMER_ID = 'cus_route_merge_1';
const STRIPE_SUBSCRIPTION_ID = 'sub_route_merge_1';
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
    let stripe;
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

    const seedPaidPro = () => {
      const periodStart = new Date(Date.now() - 15 * DAY_MS);
      const periodEnd = new Date(Date.now() + 15 * DAY_MS);
      stripe.state.subscriptions.set(
        STRIPE_SUBSCRIPTION_ID,
        stripeSubscription({ id: STRIPE_SUBSCRIPTION_ID, customer: STRIPE_CUSTOMER_ID, tier: PRO, periodStart, periodEnd, trainerId: TRAINER_ID }),
      );
      return seedSubscription({
        tier: PRO,
        status: ACTIVE,
        stripeCustomerId: STRIPE_CUSTOMER_ID,
        stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: PRO_MONTHLY_PRICE,
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
      });
    };

    const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

    const expectInvalidTier = (res) => {
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ ...INVALID_TIER, message: expect.any(String) });
    };

    beforeAll(async () => {
      useStripeConfig();
      stripe = createStripeFake();
      app = await setupApp({ logger: false, stripe });
      await app.ready();
      trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer.merge@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
      adminToken = app.jwt.sign({ sub: ADMIN_USER_ID, email: 'admin.merge@example.com', roles: [Roles.ADMIN], status: UserStatus.ACTIVE });
    });

    afterAll(async () => {
      if (app) await app.close();
      restoreStripeConfig();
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
      stripe.reset();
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

      const res = await call('POST', '/trainer/platform-plan/checkout', { tier: PLATINUM });

      expectInvalidTier(res);
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });

    it('POST /trainer/platform-plan/change should refuse PLATINUM with 400 platformPlan.invalidTier and keep the plan', async () => {
      await seedPaidPro();

      const res = await call('POST', '/trainer/platform-plan/change', { tier: PLATINUM });

      expectInvalidTier(res);
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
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
