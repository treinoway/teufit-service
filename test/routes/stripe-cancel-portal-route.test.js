import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import config from '../../config/index.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, GUARANTEE_MAX_AI_ACTIONS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';
import {
  CHECKOUT_RETURN_PATH,
  PORTAL_URL_PATH,
  STRIPE_EVENT_TYPES,
  STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeApiError,
  stripeCharge,
  stripeCheckoutSession,
  stripeEvent,
  stripeIdsOf,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const CANCEL_URL = '/trainer/platform-plan/cancel';
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const OUTSIDE_GUARANTEE = new Date(NOW.getTime() - 10 * DAY_MS);
const INSIDE_GUARANTEE = new Date(NOW.getTime() - DAY_MS);
const MODELS = [
  'user',
  'trainer',
  'platformSubscription',
  'platformSubscriptionPayment',
  'platformBillingNotification',
  'trainerStudent',
  'aiUsageEvent',
  'aiMessageEvent',
  'stripeWebhookEvent',
];

describe('cancel and Billing Portal routes on Stripe', () => {
  let app;
  let stripe;
  let world;

  const tokenFor = (userId, roles = [Roles.TRAINER]) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles, status: UserStatus.ACTIVE });
  const call = (method, url, userId, roles) => app.inject({ method, url, headers: userId ? { authorization: `Bearer ${tokenFor(userId, roles)}` } : {} });
  const cancel = (userId) => call('POST', CANCEL_URL, userId);
  const checkoutPro = (userId) =>
    app.inject({ method: 'POST', url: CHECKOUT_URL, headers: { authorization: `Bearer ${tokenFor(userId)}` }, payload: { tier: PRO, billingCycle: MONTHLY } });
  const checkoutPriceId = () => stripe.checkout.sessions.create.mock.calls[0]?.[0].line_items[0].price;
  const portal = (userId, roles) => call('POST', PORTAL_URL_PATH, userId, roles);
  const postEvent = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const firstPayment = (paid) => world.row('platformSubscriptionPayment', { stripeInvoiceId: paid.firstInvoiceId });
  const seedPaid = (spec) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: spec.paidAt, periodEnd: PERIOD_END, ...spec });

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
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('cancel outside the 7-day guarantee (criterion 9)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ paidAt: OUTSIDE_GUARANTEE, founder: true });
    });

    it('should schedule the cancellation at Stripe with cancel_at_period_end', async () => {
      await cancel(paid.userId);

      expect(stripe.subscriptions.update).toHaveBeenCalledWith(paid.stripeSubscriptionId, expect.objectContaining({ cancel_at_period_end: true }));
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('should answer cancelAtPeriodEnd true, not refunded, and keep the paid tier until the period ends', async () => {
      const res = await cancel(paid.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ cancelAtPeriodEnd: true, refunded: false });
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
    });

    it('should move the plan to FREE with no founder window and sell the next checkout at the list price when Stripe deletes the subscription at the period end', async () => {
      await cancel(paid.userId);
      const endedAt = new Date(PERIOD_END.getTime() + 60 * 1000);
      vi.setSystemTime(endedAt);
      const deleted = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), status: 'canceled' };
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, deleted);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, deleted));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({
        tier: FREE,
        cancelAtPeriodEnd: false,
        stripeSubscriptionId: null,
        founderEligibleUntil: null,
      });
      const again = await checkoutPro(paid.userId);
      expect(again.statusCode).toBe(200);
      expect(checkoutPriceId()).toBe(priceIdOf(PRO, MONTHLY));
    });

    it('should answer 502 platformPlan.checkoutFailed and keep the plan running when Stripe refuses', async () => {
      stripe.subscriptions.update.mockRejectedValueOnce(stripeApiError());

      const res = await cancel(paid.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json().messageCode).toBe('platformPlan.checkoutFailed');
      expect(storedRow(paid.trainerId).cancelAtPeriodEnd).toBe(false);
    });

    it('should schedule instead of refunding when iArnold was used beyond the guarantee limits', async () => {
      const recent = seedPaid({ key: 'ai', paidAt: INSIDE_GUARANTEE });
      for (let index = 0; index <= GUARANTEE_MAX_AI_ACTIONS; index += 1) {
        world.insert('aiUsageEvent', { trainerId: recent.trainerId, studentId: `student-${index}`, createdAt: NOW });
      }

      const res = await cancel(recent.userId);

      expect(res.json()).toEqual({ cancelAtPeriodEnd: true, refunded: false });
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    });
  });

  describe('cancel inside the 7-day guarantee (criterion 10)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ paidAt: INSIDE_GUARANTEE });
    });

    it('should refund the paid invoice payment with an idempotency key', async () => {
      await cancel(paid.userId);
      const [params, options] = stripe.refunds.create.mock.calls[0] ?? [];

      expect(stripe.refunds.create).toHaveBeenCalledOnce();
      expect(params).toEqual(expect.objectContaining({ payment_intent: paid.firstPaymentIntentId }));
      expect(options).toEqual(expect.objectContaining({ idempotencyKey: expect.any(String) }));
    });

    it('should cancel the Stripe subscription now, without proration', async () => {
      await cancel(paid.userId);
      const [subscriptionId, params] = stripe.subscriptions.cancel.mock.calls[0] ?? [];

      expect(subscriptionId).toBe(paid.stripeSubscriptionId);
      expect(params?.prorate ?? false).toBe(false);
      expect(stripe.subscriptions.update).not.toHaveBeenCalledWith(paid.stripeSubscriptionId, expect.objectContaining({ cancel_at_period_end: true }));
    });

    it('should answer refunded, move the plan to FREE and mark the payment REFUNDED', async () => {
      const res = await cancel(paid.userId);

      expect(res.json()).toEqual({ cancelAtPeriodEnd: false, refunded: true });
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
      expect(firstPayment(paid).status).toBe(REFUNDED);
    });

    it('should leave no founder window after refunding a founder and sell the next checkout at the list price', async () => {
      const founder = seedPaid({ key: 'founder', paidAt: INSIDE_GUARANTEE, founder: true });

      const res = await cancel(founder.userId);
      const again = await checkoutPro(founder.userId);

      expect(res.json().refunded).toBe(true);
      expect(storedRow(founder.trainerId)).toMatchObject({ tier: FREE, founderPricing: false, founderEligibleUntil: null });
      expect(again.json().amount).toBe(amountOf(PRO, MONTHLY));
      expect(checkoutPriceId()).toBe(priceIdOf(PRO, MONTHLY));
    });

    it('should answer 502 platformPlan.refundFailed and change nothing when Stripe refuses the refund', async () => {
      stripe.refunds.create.mockRejectedValueOnce(stripeApiError());

      const res = await cancel(paid.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(expect.objectContaining({ error: expect.any(String), messageCode: 'platformPlan.refundFailed' }));
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(firstPayment(paid).status).toBe(CONFIRMED);
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('should never echo Stripe internals on a refund failure', async () => {
      stripe.refunds.create.mockRejectedValueOnce(stripeApiError(`Invalid API Key provided: ${STRIPE_SECRET_KEY}`));

      const res = await cancel(paid.userId);

      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain(STRIPE_SECRET_KEY);
    });

    it('should retry the refund of the same payment with the same idempotency key', async () => {
      stripe.refunds.create.mockRejectedValueOnce(stripeApiError());
      await cancel(paid.userId);

      await cancel(paid.userId);
      const keys = stripe.refunds.create.mock.calls.map(([, options]) => options?.idempotencyKey);

      expect(keys).toHaveLength(2);
      expect(keys[0]).toEqual(expect.any(String));
      expect(keys[1]).toBe(keys[0]);
    });

    it('should not cancel twice when the charge.refunded webhook of that refund arrives', async () => {
      await cancel(paid.userId);
      const refunded = stripeCharge({ id: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount: Math.round(paid.amount * 100), amountRefunded: Math.round(paid.amount * 100), refunded: true });
      stripe.state.charges.set(paid.firstChargeId, refunded);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, refunded));

      expect(res.statusCode).toBe(200);
      expect(stripe.subscriptions.cancel).toHaveBeenCalledOnce();
      expect(storedRow(paid.trainerId).tier).toBe(FREE);
    });
  });

  describe('cancel a BETA plan whose Stripe subscription is still in its trial', () => {
    const TRIAL_END = new Date('2027-03-17T12:00:00.000Z');
    let beta;
    let ids;

    beforeEach(() => {
      ids = stripeIdsOf('beta');
      beta = seedTrainer(world, {
        key: 'beta',
        subscription: {
          tier: BETA,
          status: ACTIVE,
          pendingTier: PRO,
          founderPricing: true,
          billingCycle: MONTHLY,
          priceAmount: amountOf(PRO, MONTHLY, true),
          currentPeriodStart: TRIAL_END,
          stripeCustomerId: ids.customerId,
          stripeSubscriptionId: ids.stripeSubscriptionId,
        },
      });
      stripe.state.subscriptions.set(
        ids.stripeSubscriptionId,
        stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, founder: true, status: 'trialing', trialEnd: TRIAL_END, periodStart: NOW, periodEnd: TRIAL_END, trainerId: beta.trainerId }),
      );
    });

    it('should cancel the trial subscription at Stripe now, without any refund', async () => {
      const res = await cancel(beta.userId);

      expect(res.statusCode).toBe(200);
      expect(stripe.subscriptions.cancel.mock.calls.map(([id]) => id)).toEqual([ids.stripeSubscriptionId]);
      expect(stripe.refunds.create).not.toHaveBeenCalled();
      expect(res.json().refunded ?? false).toBe(false);
    });

    it('should keep the trainer on BETA and free the row for a new checkout', async () => {
      await cancel(beta.userId);

      expect(storedRow(beta.trainerId)).toMatchObject({
        tier: BETA,
        status: ACTIVE,
        pendingTier: null,
        stripeSubscriptionId: null,
        checkoutPendingSince: null,
        cancelAtPeriodEnd: false,
      });
    });

    it('should keep the founder price for the next checkout, since nothing was ever charged', async () => {
      await cancel(beta.userId);

      const again = await checkoutPro(beta.userId);

      expect(again.statusCode).toBe(200);
      expect(checkoutPriceId()).toBe(priceIdOf(PRO, MONTHLY, true));
    });

    it('should ignore the customer.subscription.deleted Stripe sends for that subscription afterwards', async () => {
      await cancel(beta.userId);
      const deleted = stripe.state.subscriptions.get(ids.stripeSubscriptionId);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, deleted));

      expect(res.statusCode).toBe(200);
      expect(storedRow(beta.trainerId)).toMatchObject({ tier: BETA, status: ACTIVE });
    });
  });

  describe('cancel an unpaid checkout', () => {
    it('should drop the open checkout and expire its session', async () => {
      const ids = stripeIdsOf('open');
      const trainer = seedTrainer(world, {
        key: 'open',
        subscription: { tier: FREE, stripeCustomerId: ids.customerId, stripeCheckoutSessionId: ids.checkoutSessionId, checkoutPendingSince: new Date(NOW.getTime() - 60 * 1000) },
      });
      stripe.state.sessions.set(ids.checkoutSessionId, stripeCheckoutSession({ id: ids.checkoutSessionId, customer: ids.customerId, trainerId: trainer.trainerId, status: 'open', paymentStatus: 'unpaid' }));

      const res = await cancel(trainer.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json().cancelAtPeriodEnd).toBe(false);
      expect(stripe.checkout.sessions.expire.mock.calls.map(([id]) => id)).toEqual([ids.checkoutSessionId]);
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: null, stripeCheckoutSessionId: null });
    });
  });

  describe('POST /trainer/platform-plan/portal (criterion 13)', () => {
    it('should answer only the URL of a Billing Portal session of the trainer\'s customer', async () => {
      const paid = seedPaid({ paidAt: OUTSIDE_GUARANTEE });

      const res = await portal(paid.userId);
      const session = await stripe.billingPortal.sessions.create.mock.results[0]?.value;

      expect(res.statusCode).toBe(200);
      expect(session?.url).toEqual(expect.stringMatching(/^https:\/\/billing\.stripe\.com\//));
      expect(res.json()).toEqual({ url: session.url });
    });

    it('should open the session for the stored customer with /assinatura as the return URL', async () => {
      const paid = seedPaid({ paidAt: OUTSIDE_GUARANTEE });

      await portal(paid.userId);
      const [params] = stripe.billingPortal.sessions.create.mock.calls[0] ?? [];

      expect(params?.customer).toBe(paid.customerId);
      expect(params?.return_url?.startsWith(`${config.web.baseUrl}${CHECKOUT_RETURN_PATH}`)).toBe(true);
    });

    it('should answer 409 resource.conflict to a trainer without a Stripe customer', async () => {
      const trainer = seedTrainer(world, { key: 'nocus', subscription: { tier: FREE } });

      const res = await portal(trainer.userId);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(expect.objectContaining({ error: expect.any(String), messageCode: 'resource.conflict', message: expect.any(String) }));
      expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    });

    it('should answer 502 platformPlan.checkoutFailed when Stripe fails', async () => {
      const paid = seedPaid({ paidAt: OUTSIDE_GUARANTEE });
      stripe.billingPortal.sessions.create.mockRejectedValueOnce(stripeApiError());

      const res = await portal(paid.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json().messageCode).toBe('platformPlan.checkoutFailed');
    });

    it('should answer 404 while platform billing is off', async () => {
      const paid = seedPaid({ paidAt: OUTSIDE_GUARANTEE });
      const whileOn = await portal(paid.userId);
      stripe.billingPortal.sessions.create.mockClear();
      restoreBillingConfig();

      const res = await portal(paid.userId);

      expect(whileOn.statusCode).toBe(200);
      expect(res.statusCode).toBe(404);
      expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    });

    it('should answer 404 to a trainer who is not an admin in the admins mode', async () => {
      enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
      const plain = seedPlainTrainer(world, { subscription: { tier: PRO, stripeCustomerId: 'cus_plain' } });
      const admin = seedAdminTrainer(world, { subscription: { tier: PRO, stripeCustomerId: 'cus_admin' } });
      const adminRes = await portal(admin.userId);
      stripe.billingPortal.sessions.create.mockClear();

      const res = await portal(plain.userId);

      expect(adminRes.statusCode).toBe(200);
      expect(res.statusCode).toBe(404);
      expect(stripe.billingPortal.sessions.create).not.toHaveBeenCalled();
    });

    it('should answer 401 without a token', async () => {
      const res = await portal(null);

      expect(res.statusCode).toBe(401);
    });

    it('should answer 403 to a student', async () => {
      const res = await portal('student-user', []);

      expect(res.statusCode).toBe(403);
    });
  });
});
