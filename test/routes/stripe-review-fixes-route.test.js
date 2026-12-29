import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_BILLING_TYPES, ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS } from '../../src/constants/stripe-billing.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeCheckoutSession,
  stripeEvent,
  stripeIdsOf,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const TRIAL_END = new Date('2027-03-17T12:00:00.000Z');
const TRIAL_PERIOD_END = new Date('2027-04-17T12:00:00.000Z');
const CHECKOUT_OPENED_AT = new Date(NOW.getTime() - 5 * 60 * 1000);
const PLAN_URL = '/trainer/platform-plan';
const CANCEL_URL = '/trainer/platform-plan/cancel';
const CHANGE_URL = '/trainer/platform-plan/change';
const UPGRADE_INVOICE_ID = 'in_upgrade_a';
const PRORATION_CENTS = 4667;
const SOMEBODY_ELSES_CUSTOMER_ID = 'cus_somebody_else';
const TRIALING = 'trialing';
const OPEN_STATUS = 'open';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'aiMessageEvent', 'stripeWebhookEvent'];

// Seeds a BETA trainer who bought PRO during the beta: a linked Stripe subscription in trial, no payment yet.
function seedBetaTrial(world, stripe) {
  const ids = stripeIdsOf('beta');
  const trainer = seedTrainer(world, {
    key: 'beta',
    subscription: {
      tier: BETA,
      status: ACTIVE,
      stripeCustomerId: ids.customerId,
      stripeSubscriptionId: ids.stripeSubscriptionId,
      pendingTier: PRO,
      billingCycle: MONTHLY,
      priceAmount: amountOf(PRO, MONTHLY, true),
      founderPricing: true,
      currentPeriodStart: TRIAL_END,
      currentPeriodEnd: null,
      checkoutPendingSince: null,
    },
  });
  stripe.state.subscriptions.set(
    ids.stripeSubscriptionId,
    stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, founder: true, status: TRIALING, periodStart: TRIAL_END, periodEnd: TRIAL_PERIOD_END, trialEnd: TRIAL_END, trainerId: trainer.trainerId }),
  );
  return { ...trainer, ...ids };
}

// Seeds a FREE trainer whose checkout is being cancelled locally (session and claim already cleared) while Stripe completed the payment.
function seedCancelInFlight(world, stripe) {
  const ids = stripeIdsOf('race');
  const trainer = seedTrainer(world, {
    key: 'race',
    subscription: { tier: FREE, stripeCustomerId: ids.customerId, stripeCheckoutSessionId: null, checkoutPendingSince: null, stripeSubscriptionId: null },
  });
  stripe.state.subscriptions.set(
    ids.stripeSubscriptionId,
    stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, periodStart: NOW, periodEnd: PERIOD_END, trainerId: trainer.trainerId }),
  );
  const session = stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId: trainer.trainerId });
  return { ...trainer, ...ids, session };
}

describe('Stripe review fixes on platform-plan-route and stripe-webhook-route', () => {
  let app;
  let stripe;
  let world;

  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (method, url, userId, payload) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
  const postEvent = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });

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
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('GET /trainer/platform-plan payment method (review #4, cross-repo #1)', () => {
    it('should answer a card payment method for a BETA trainer whose Stripe trial has no payment yet', async () => {
      const beta = seedBetaTrial(world, stripe);

      const res = await call('GET', PLAN_URL, beta.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json().paymentMethod).toEqual({ billingType: ASAAS_BILLING_TYPES.CREDIT_CARD });
    });

    it('should let that BETA trainer cancel the trial, keeping BETA', async () => {
      const beta = seedBetaTrial(world, stripe);

      const res = await call('POST', CANCEL_URL, beta.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ cancelAtPeriodEnd: false, refunded: false });
      expect(stripe.subscriptions.cancel.mock.calls.map(([id]) => id)).toEqual([beta.stripeSubscriptionId]);
      expect(storedRow(beta.trainerId)).toMatchObject({ tier: BETA, stripeSubscriptionId: null });
    });

    it('should keep paymentMethod null for a row with a Stripe customer but no subscription', async () => {
      const ids = stripeIdsOf('free');
      const trainer = seedTrainer(world, { key: 'free', subscription: { tier: FREE, stripeCustomerId: ids.customerId, stripeSubscriptionId: null } });

      const res = await call('GET', PLAN_URL, trainer.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json().paymentMethod).toBeNull();
    });
  });

  describe('checkout.session.completed while a local cancel is in flight (review #6)', () => {
    it('should answer 503 in the unified error shape, record nothing and keep the row', async () => {
      const race = seedCancelInFlight(world, stripe);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, race.session));

      expect(res.statusCode).toBe(STRIPE_ERRORS.EVENT_NOT_READY.status);
      expect(res.json()).toMatchObject({ error: STRIPE_ERRORS.EVENT_NOT_READY.code, messageCode: STRIPE_ERRORS.EVENT_NOT_READY.messageCode, message: expect.any(String) });
      expect(world.rows('stripeWebhookEvent')).toEqual([]);
      expect(storedRow(race.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    });

    it('should link the plan when the cancel gives the session back and Stripe retries the event', async () => {
      const race = seedCancelInFlight(world, stripe);
      const event = stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, race.session);
      const first = await postEvent(event);
      await world.prisma.platformSubscription.updateMany({
        where: { trainerId: race.trainerId },
        data: { stripeCheckoutSessionId: race.checkoutSessionId, checkoutPendingSince: CHECKOUT_OPENED_AT, billingCycle: MONTHLY, priceAmount: amountOf(PRO, MONTHLY) },
      });

      const retry = await postEvent(event);

      expect([first.statusCode, retry.statusCode]).toEqual([STRIPE_ERRORS.EVENT_NOT_READY.status, 200]);
      expect(storedRow(race.trainerId)).toMatchObject({ tier: PRO, stripeSubscriptionId: race.stripeSubscriptionId, checkoutPendingSince: null });
    });

    it('should consume a session of another Stripe customer (answer 200, recorded)', async () => {
      const race = seedCancelInFlight(world, stripe);
      const foreign = { ...race.session, customer: SOMEBODY_ELSES_CUSTOMER_ID };

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, foreign));

      expect(res.statusCode).toBe(200);
      expect(world.rows('stripeWebhookEvent')).toHaveLength(1);
    });
  });

  describe('POST /trainer/platform-plan/change back to the current tier while an upgrade invoice is unpaid (review #2)', () => {
    it('should void the pending invoice and clear the pending upgrade', async () => {
      const paid = seedStripePaidTrainer(world, stripe, {
        tier: PRO,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID },
      });
      stripe.state.invoices.set(
        UPGRADE_INVOICE_ID,
        stripeInvoice({
          id: UPGRADE_INVOICE_ID,
          subscription: paid.stripeSubscriptionId,
          customer: paid.customerId,
          tier: DIAMOND,
          amount: PRORATION_CENTS,
          status: OPEN_STATUS,
          billingReason: STRIPE_BILLING_REASONS.UPDATE,
          periodStart: NOW,
          periodEnd: PERIOD_END,
        }),
      );

      const res = await call('POST', CHANGE_URL, paid.userId, { tier: PRO });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: PRO, pendingTier: null });
      expect(stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId)).toEqual([UPGRADE_INVOICE_ID]);
      expect(storedRow(paid.trainerId)).toMatchObject({ pendingTier: null, stripePendingInvoiceId: null });
    });
  });
});
