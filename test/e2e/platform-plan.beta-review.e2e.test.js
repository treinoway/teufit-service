import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { createTrainerWithToken } from '../helpers/admin-users.js';
import { prisma } from '../../src/db.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  createStripeFake,
  restoreStripeConfig,
  signedWebhook,
  stripeCheckoutSession,
  stripeEvent,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const NO_PAID_SUBSCRIPTION_ERROR = 'PLATFORM_PLAN_NO_PAID_SUBSCRIPTION';
const PERIOD_DAYS = 30;

e2eDescribe('e2e: BETA plan review fixes', () => {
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
    await prisma.stripeWebhookEvent.deleteMany();
    stripe.reset();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  function authHeader(accessToken, extra = {}) {
    return { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', ...extra };
  }

  function post(url, accessToken, payload) {
    return app.inject({ method: 'POST', url, headers: authHeader(accessToken), payload });
  }

  function postEvent(event) {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  }

  function storedSubscription(trainerId) {
    return prisma.platformSubscription.findUnique({ where: { trainerId } });
  }

  async function startCheckout(accessToken) {
    const res = await post('/trainer/platform-plan/checkout', accessToken, { tier: PRO });
    expect(res.statusCode).toBe(200);
  }

  async function completeCheckout(trainerId) {
    const row = await storedSubscription(trainerId);
    const stripeSubscriptionId = `sub_e2e_review_${trainerId.slice(0, 8)}`;
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    stripe.state.subscriptions.set(
      stripeSubscriptionId,
      stripeSubscription({ id: stripeSubscriptionId, customer: row.stripeCustomerId, tier: PRO, periodStart: now, periodEnd: new Date(now.getTime() + PERIOD_DAYS * DAY_MS), trainerId }),
    );
    const session = stripeCheckoutSession({ id: row.stripeCheckoutSessionId, subscription: stripeSubscriptionId, customer: row.stripeCustomerId, trainerId });
    stripe.state.sessions.set(session.id, session);
    const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, session));
    expect(res.statusCode).toBe(200);
  }

  async function expireCheckout(trainerId) {
    const row = await storedSubscription(trainerId);
    const session = stripeCheckoutSession({ id: row.stripeCheckoutSessionId, customer: row.stripeCustomerId, trainerId, status: 'expired', paymentStatus: 'unpaid' });
    stripe.state.sessions.set(session.id, session);
    const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_EXPIRED, session));
    expect(res.statusCode).toBe(200);
  }

  describe.each([FREE, BETA])('%s trainer with an unpaid checkout', (startingTier) => {
    it('should not be able to change tier before paying', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, startingTier);
      await startCheckout(accessToken);

      const res = await post('/trainer/platform-plan/change', accessToken, { tier: DIAMOND });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: NO_PAID_SUBSCRIPTION_ERROR, messageCode: 'resource.conflict' });
      expect((await storedSubscription(trainerId)).tier).toBe(startingTier);
    });

    it('should be able to change tier once the checkout is paid', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, startingTier);
      await startCheckout(accessToken);
      await completeCheckout(trainerId);

      const res = await post('/trainer/platform-plan/change', accessToken, { tier: DIAMOND });

      expect(res.statusCode).toBe(200);
      expect(await storedSubscription(trainerId)).toMatchObject({ tier: DIAMOND, checkoutPendingSince: null });
    });
  });

  describe('BETA trainer who abandons a checkout', () => {
    it('should keep BETA and drop the checkout once Stripe expires the session', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, BETA);
      await startCheckout(accessToken);

      await expireCheckout(trainerId);

      expect(await storedSubscription(trainerId)).toMatchObject({
        tier: BETA,
        status: 'ACTIVE',
        stripeCheckoutSessionId: null,
        checkoutPendingSince: null,
        stripeSubscriptionId: null,
        pastDueSince: null,
      });
    });
  });

  describe('cancel route content-type handling', () => {
    it('should still reject a malformed JSON body sent with a content-length', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId, PRO);

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/cancel',
        headers: authHeader(accessToken),
        payload: '{not-json',
      });

      expect(res.statusCode).toBe(400);
    });
  });
});
