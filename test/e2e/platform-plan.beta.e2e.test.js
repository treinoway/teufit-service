import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { createTrainerWithToken } from '../helpers/admin-users.js';
import { prisma } from '../../src/db.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const BETA_TIER = 'BETA';
const NO_PAID_SUBSCRIPTION_ERROR = 'PLATFORM_PLAN_NO_PAID_SUBSCRIPTION';
const CONFLICT_MESSAGE_CODE = 'resource.conflict';
const { FREE, PRO } = PLATFORM_PLAN_TIERS;

e2eDescribe('e2e: BETA platform plan', () => {
  let app;
  let stripe;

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
    stripe.reset();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  function authHeader(accessToken) {
    return { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' };
  }

  function post(url, accessToken, payload) {
    return app.inject({ method: 'POST', url, headers: authHeader(accessToken), payload });
  }

  function expectErrorContract(body, { error, messageCode }) {
    expect(body).toMatchObject({ error, messageCode, message: expect.any(String) });
    expect(body).toHaveProperty('details');
  }

  function expectNoStripeWrites() {
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
  }

  describe('GET /trainer/platform-plan for a BETA trainer', () => {
    it('should return tier BETA with DIAMOND-equivalent limits', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA_TIER);

      const res = await app.inject({ method: 'GET', url: '/trainer/platform-plan', headers: authHeader(accessToken) });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        tier: BETA_TIER,
        limits: {
          studentCap: null,
          aiActionsPerStudent: null,
          aiActionsTrainerCap: 1000,
          branding: true,
          championships: true,
        },
      });
    });

    it('should expose tier BETA in GET /me platformPlan', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA_TIER);

      const res = await app.inject({ method: 'GET', url: '/me', headers: authHeader(accessToken) });

      expect(res.statusCode).toBe(200);
      expect(res.json().platformPlan.tier).toBe(BETA_TIER);
    });
  });

  describe('BETA is never purchasable', () => {
    it('should answer 400 validation.failed on checkout with tier BETA and not call Stripe', async () => {
      const { accessToken } = await createTrainerWithToken(app);

      const res = await post('/trainer/platform-plan/checkout', accessToken, { tier: BETA_TIER });

      expect(res.statusCode).toBe(400);
      expectErrorContract(res.json(), { error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expectNoStripeWrites();
    });

    it('should answer 400 validation.failed on change with tier BETA and not call Stripe', async () => {
      const { accessToken } = await createTrainerWithToken(app);

      const res = await post('/trainer/platform-plan/change', accessToken, { tier: BETA_TIER });

      expect(res.statusCode).toBe(400);
      expectErrorContract(res.json(), { error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expectNoStripeWrites();
    });
  });

  describe('change and cancel without a paid subscription', () => {
    it('should answer 409 PLATFORM_PLAN_NO_PAID_SUBSCRIPTION on change for a BETA trainer', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA_TIER);

      const res = await post('/trainer/platform-plan/change', accessToken, { tier: PRO });

      expect(res.statusCode).toBe(409);
      expectErrorContract(res.json(), { error: NO_PAID_SUBSCRIPTION_ERROR, messageCode: CONFLICT_MESSAGE_CODE });
    });

    it('should keep the BETA tier after a rejected change', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA_TIER);

      await post('/trainer/platform-plan/change', accessToken, { tier: PRO });

      const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(subscription.tier).toBe(BETA_TIER);
    });

    it('should answer 409 PLATFORM_PLAN_NO_PAID_SUBSCRIPTION on cancel for a BETA trainer', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA_TIER);

      const res = await post('/trainer/platform-plan/cancel', accessToken);

      expect(res.statusCode).toBe(409);
      expectErrorContract(res.json(), { error: NO_PAID_SUBSCRIPTION_ERROR, messageCode: CONFLICT_MESSAGE_CODE });
    });

    it('should block a FREE row without a paid subscription from self-granting a paid tier', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, FREE);

      const res = await post('/trainer/platform-plan/change', accessToken, { tier: PRO });

      expect(res.statusCode).toBe(409);
      expectErrorContract(res.json(), { error: NO_PAID_SUBSCRIPTION_ERROR, messageCode: CONFLICT_MESSAGE_CODE });
    });
  });
});
