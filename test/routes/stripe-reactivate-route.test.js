import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import config from '../../config/index.js';
import { platformPlanRoutes } from '../../api/routes/platform-plan-route.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  restoreStripeConfig,
  seedInvoiceCards,
  seedStripePaidTrainer,
  signedWebhook,
  stripeApiError,
  stripeEvent,
  stripePaymentMethod,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { PRO } = PLATFORM_PLAN_TIERS;
const { CHANGE_NOT_ALLOWED } = PLATFORM_PLAN_ERRORS;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const CANCEL_URL = '/trainer/platform-plan/cancel';
const REACTIVATE_URL = '/trainer/platform-plan/reactivate';
const CARD_STATUSES = ['OK', 'MISSING', 'EXPIRING', 'UNKNOWN'];
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'aiMessageEvent', 'stripeWebhookEvent'];
const REACTIVATED = Object.freeze({
  cancelAtPeriodEnd: false,
  nextChargeAt: PERIOD_END.toISOString(),
  nextChargeAmount: amountOf(PRO),
  cardStatus: 'OK',
  card: { brand: 'visa', last4: '4242' },
});

describe('POST /trainer/platform-plan/reactivate', () => {
  let app;
  let stripe;
  let world;
  let paid;

  const tokenFor = (userId, roles) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles, status: UserStatus.ACTIVE });
  const post = (url, { userId = paid.userId, roles = [Roles.TRAINER], headers = {} } = {}) =>
    app.inject({ method: 'POST', url, headers: { ...(userId ? { authorization: `Bearer ${tokenFor(userId, roles)}` } : {}), ...headers } });
  const cancel = () => post(CANCEL_URL);
  const reactivate = (options) => post(REACTIVATE_URL, options);
  const deliver = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const atStripe = () => stripe.state.subscriptions.get(paid.stripeSubscriptionId);
  const subscriptionUpdated = () => stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, structuredClone(atStripe()));
  const storedRow = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const updateRow = (data) => world.prisma.platformSubscription.update({ where: { trainerId: paid.trainerId }, data });

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
    await app.ready();
    world = hoisted.world;
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await world.prisma[model].deleteMany();
    stripe.reset();
    useIncludablePayments(stripe);
    enableBilling({ betaEndDate: BETA_END_DATE });
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END });
    atStripe().latest_invoice = paid.firstInvoiceId;
    const card = stripePaymentMethod({ id: 'pm_default', customer: paid.customerId, created: PERIOD_START });
    seedInvoiceCards(stripe, { customerId: paid.customerId, paymentIntentId: paid.firstPaymentIntentId, payingCard: card, defaultCard: card });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('after a cancellation', () => {
    beforeEach(async () => {
      await cancel();
      expect(storedRow().cancelAtPeriodEnd).toBe(true);
    });

    it('should answer 200 with the next charge and the card', async () => {
      const res = await reactivate();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(REACTIVATED);
    });

    it('should leave neither the row nor Stripe cancelled', async () => {
      await reactivate();

      expect(storedRow()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: false });
      expect(atStripe().cancel_at_period_end).toBe(false);
    });

    it('should answer the same when asked twice', async () => {
      await reactivate();

      const res = await reactivate();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(REACTIVATED);
    });

    it('should let the plan be cancelled again', async () => {
      await reactivate();

      await cancel();

      expect(storedRow().cancelAtPeriodEnd).toBe(true);
      expect(atStripe().cancel_at_period_end).toBe(true);
    });

    it('should answer a null card when no default card is saved', async () => {
      stripe.state.customers.get(paid.customerId).invoice_settings.default_payment_method = null;
      stripe.state.invoices.get(paid.firstInvoiceId).status = 'open';

      const res = await reactivate();

      expect(res.json()).toEqual({ ...REACTIVATED, cardStatus: 'MISSING', card: null });
    });

    it('should accept a JSON content type without a body', async () => {
      const res = await reactivate({ headers: { 'content-type': 'application/json' } });

      expect(res.statusCode).toBe(200);
    });

    it('should stay not cancelled when customer.subscription.updated is processed before the row is written', async () => {
      const applyUpdate = stripe.subscriptions.update.getMockImplementation();
      let webhook;
      stripe.subscriptions.update.mockImplementationOnce(async (...args) => {
        const answer = await applyUpdate(...args);
        webhook = await deliver(subscriptionUpdated());
        return answer;
      });

      const res = await reactivate();

      expect(webhook?.statusCode).toBe(200);
      expect(res.statusCode).toBe(200);
      expect(storedRow().cancelAtPeriodEnd).toBe(false);
    });

    it('should stay not cancelled when the customer.subscription.updated of the cancellation arrives late', async () => {
      const lateEvent = subscriptionUpdated();
      const res = await reactivate();

      const webhook = await deliver(lateEvent);

      expect(res.statusCode).toBe(200);
      expect(webhook.statusCode).toBe(200);
      expect(storedRow().cancelAtPeriodEnd).toBe(false);
    });

    it('should answer 502 without Stripe internals when Stripe fails', async () => {
      stripe.subscriptions.update.mockRejectedValue(stripeApiError(`Invalid API Key provided: ${STRIPE_SECRET_KEY}`));

      const res = await reactivate();

      expect(res.statusCode).toBe(502);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: 'platformPlan.checkoutFailed', message: expect.any(String) });
      expect(res.body).not.toContain(STRIPE_SECRET_KEY);
    });

    it('should answer 409 in the unified error shape for a plan that is past due', async () => {
      await updateRow({ status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE });

      const res = await reactivate();

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: CHANGE_NOT_ALLOWED.code, messageCode: CHANGE_NOT_ALLOWED.messageCode, message: expect.any(String) });
    });
  });

  describe('guards', () => {
    it('should answer 401 without a token', async () => {
      const res = await reactivate({ userId: null });

      expect(res.statusCode).toBe(401);
    });

    it('should answer 403 to a user who is not a trainer', async () => {
      const res = await reactivate({ userId: 'student-user', roles: [] });

      expect(res.statusCode).toBe(403);
    });

    it('should answer 404 while platform billing is off', async () => {
      const whileOn = await reactivate();
      restoreBillingConfig();

      const res = await reactivate();

      expect(whileOn.statusCode).toBe(200);
      expect(res.statusCode).toBe(404);
    });

    it('should answer 404 while there is no Stripe client', async () => {
      const whileOn = await reactivate();
      app.stripe = null;

      const res = await reactivate().finally(() => {
        app.stripe = stripe;
      });

      expect(whileOn.statusCode).toBe(200);
      expect(res.statusCode).toBe(404);
    });
  });

  describe('registration', () => {
    it('should have its own rate limit entry with the values of the cancel one', async () => {
      const routes = [];
      const bare = Fastify({ logger: false });
      bare.addHook('onRoute', (route) => routes.push(route));
      await bare.register(platformPlanRoutes);
      await bare.close();
      const { cancel: cancelLimit, reactivate: reactivateLimit } = config.rateLimit.platformPlan;

      expect(reactivateLimit).toEqual(cancelLimit);
      expect(routes.find((route) => route.url === REACTIVATE_URL)?.config.rateLimit).toBe(reactivateLimit);
    });

    it('should document every answer and the card statuses', () => {
      const responses = app.swagger().paths[REACTIVATE_URL]?.post.responses ?? {};

      expect(Object.keys(responses).sort()).toEqual(['200', '401', '403', '404', '409', '500', '502']);
      expect([...responses[200].content['application/json'].schema.properties.cardStatus.enum].sort()).toEqual([...CARD_STATUSES].sort());
    });
  });
});
