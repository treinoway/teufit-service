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
import { ASAAS_BILLING_TYPES, ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, FIRST_CHARGE_DATE_AFTER_BETA, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';
import {
  CHECKOUT_CANCEL_QUERY,
  CHECKOUT_SUCCESS_QUERY,
  STRIPE_SECRET_KEY,
  amountOf,
  checkoutUrlOf,
  createStripeFake,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  stripeApiError,
  stripeCheckoutSession,
  toUnix,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const TODAY_SAO_PAULO = '2026-12-20';
const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const PLAN_URL = '/trainer/platform-plan';
const SAO_PAULO_OFFSET_MS = 3 * 60 * 60 * 1000;
const FIRST_CHARGE_DAY_START = new Date(Date.parse(`${FIRST_CHARGE_DATE_AFTER_BETA}T00:00:00.000Z`) + SAO_PAULO_OFFSET_MS);
const FIRST_CHARGE_DAY_END = new Date(FIRST_CHARGE_DAY_START.getTime() + DAY_MS);
const OLD_SESSION_ID = 'cs_old_open';
const EXISTING_CUSTOMER_ID = 'cus_existing_a';
const INVALID_TAX_ID = '123';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'stripeWebhookEvent'];

describe('POST /trainer/platform-plan/checkout on Stripe', () => {
  let app;
  let stripe;
  let world;

  const tokenFor = (userId, roles = [Roles.TRAINER]) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles, status: UserStatus.ACTIVE });
  const call = (method, url, userId, payload) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
  const checkout = (userId, payload = { tier: PRO, billingCycle: MONTHLY }) => call('POST', CHECKOUT_URL, userId, payload);
  const sessionParams = () => stripe.checkout.sessions.create.mock.calls[0][0];
  const sessionOptions = () => stripe.checkout.sessions.create.mock.calls[0][1];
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
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('for a FREE trainer (criterion 2)', () => {
    let trainer;

    beforeEach(() => {
      trainer = seedTrainer(world, { subscription: { tier: FREE } });
    });

    it('should answer 200 without billingType nor cpfCnpj', async () => {
      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(200);
    });

    it('should create a Checkout Session in subscription mode for the PRO monthly list price, card only', async () => {
      await checkout(trainer.userId);

      expect(stripe.checkout.sessions.create).toHaveBeenCalledOnce();
      expect(sessionParams()).toEqual(
        expect.objectContaining({
          mode: 'subscription',
          line_items: [expect.objectContaining({ price: priceIdOf(PRO, MONTHLY), quantity: 1 })],
          allowed_payment_method_types: ['card'],
        }),
      );
      expect(sessionParams()).not.toHaveProperty('payment_method_types');
    });

    it('should tie the session and its subscription to the trainer', async () => {
      await checkout(trainer.userId);

      expect(sessionParams().client_reference_id).toBe(trainer.trainerId);
      expect(sessionParams().subscription_data?.metadata).toEqual(expect.objectContaining({ trainerId: trainer.trainerId }));
    });

    it('should send the trainer back to /assinatura?checkout=success|cancel', async () => {
      await checkout(trainer.userId);

      expect(sessionParams().success_url.startsWith(`${config.web.baseUrl}${CHECKOUT_SUCCESS_QUERY}`)).toBe(true);
      expect(sessionParams().cancel_url.startsWith(`${config.web.baseUrl}${CHECKOUT_CANCEL_QUERY}`)).toBe(true);
    });

    it('should create the Stripe customer once, with an idempotency key, and use it on the session', async () => {
      await checkout(trainer.userId);

      expect(stripe.customers.create).toHaveBeenCalledOnce();
      expect(stripe.customers.create.mock.calls[0][0]).toEqual(expect.objectContaining({ email: 'trainer.a@example.com' }));
      expect(stripe.customers.create.mock.calls[0][1]).toEqual(expect.objectContaining({ idempotencyKey: expect.any(String) }));
      expect(sessionParams().customer).toBe(storedRow(trainer.trainerId).stripeCustomerId);
    });

    it('should create the session with an idempotency key', async () => {
      await checkout(trainer.userId);

      expect(sessionOptions()).toEqual(expect.objectContaining({ idempotencyKey: expect.any(String) }));
    });

    it('should answer the session URL as checkoutUrl and no Pix data', async () => {
      const res = await checkout(trainer.userId);
      const [session] = [...stripe.state.sessions.values()];

      expect(res.json()).toEqual(
        expect.objectContaining({
          checkoutUrl: checkoutUrlOf(session.id),
          qrCode: null,
          pixCopyPaste: null,
          dueDate: TODAY_SAO_PAULO,
          amount: amountOf(PRO, MONTHLY),
          billingCycle: MONTHLY,
          firstChargeDate: TODAY_SAO_PAULO,
        }),
      );
      expect(res.json().dueDate).toBe(res.json().firstChargeDate);
    });

    it('should keep the tier FREE and store the open checkout on the row', async () => {
      await checkout(trainer.userId);
      const [session] = [...stripe.state.sessions.values()];

      expect(storedRow(trainer.trainerId)).toMatchObject({
        tier: FREE,
        stripeCheckoutSessionId: session.id,
        stripeCustomerId: session.customer,
        checkoutPendingSince: NOW,
      });
    });

    it('should answer checkoutPending true on GET /trainer/platform-plan afterwards', async () => {
      await checkout(trainer.userId);

      const res = await call('GET', PLAN_URL, trainer.userId);

      expect(res.json()).toMatchObject({ tier: FREE, checkoutPending: true });
    });

    it('should use the yearly price for billingCycle YEARLY', async () => {
      const res = await checkout(trainer.userId, { tier: PRO, billingCycle: YEARLY });

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(PRO, YEARLY));
      expect(res.json()).toMatchObject({ amount: amountOf(PRO, YEARLY), billingCycle: YEARLY });
    });

    it('should default to the monthly cycle', async () => {
      await checkout(trainer.userId, { tier: DIAMOND });

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(DIAMOND, MONTHLY));
    });

    it('should accept the legacy billingType CREDIT_CARD and ignore a cpfCnpj', async () => {
      const res = await checkout(trainer.userId, { tier: PRO, billingCycle: MONTHLY, billingType: ASAAS_BILLING_TYPES.CREDIT_CARD, cpfCnpj: INVALID_TAX_ID });

      expect(res.statusCode).toBe(200);
      expect(stripe.checkout.sessions.create).toHaveBeenCalledOnce();
    });

    it('should not start a trial for a trainer who is not BETA', async () => {
      await checkout(trainer.userId);

      expect(sessionParams().subscription_data?.trial_end).toBeUndefined();
    });
  });

  describe('founder prices', () => {
    it('should use the founder price while the trainer is inside the founder window', async () => {
      const trainer = seedTrainer(world, { subscription: { tier: FREE, founderEligibleUntil: new Date(NOW.getTime() + 10 * DAY_MS) } });

      const res = await checkout(trainer.userId);

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(PRO, MONTHLY, true));
      expect(res.json().amount).toBe(amountOf(PRO, MONTHLY, true));
    });

    it('should use the list price once the founder window is over', async () => {
      const trainer = seedTrainer(world, { subscription: { tier: FREE, founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) } });

      await checkout(trainer.userId);

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(PRO, MONTHLY));
    });

    it('should sell STARTER at the list price even to a founder', async () => {
      const trainer = seedTrainer(world, { subscription: { tier: FREE, founderEligibleUntil: new Date(NOW.getTime() + 10 * DAY_MS) } });

      await checkout(trainer.userId, { tier: STARTER, billingCycle: MONTHLY });

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(STARTER, MONTHLY));
    });
  });

  describe('for a BETA trainer before the beta ends (criterion 3)', () => {
    let trainer;

    beforeEach(() => {
      trainer = seedTrainer(world, { subscription: { tier: BETA } });
    });

    it('should defer the first charge with trial_end on the first charge day of today\'s terms', async () => {
      await checkout(trainer.userId);
      const trialEnd = sessionParams().subscription_data?.trial_end;

      expect(trialEnd).toBeGreaterThanOrEqual(toUnix(FIRST_CHARGE_DAY_START));
      expect(trialEnd).toBeLessThan(toUnix(FIRST_CHARGE_DAY_END));
    });

    it('should use the founder price', async () => {
      await checkout(trainer.userId);

      expect(sessionParams().line_items[0].price).toBe(priceIdOf(PRO, MONTHLY, true));
    });

    it('should answer the deferred first charge date and the founder amount', async () => {
      const res = await checkout(trainer.userId);

      expect(res.json()).toMatchObject({ firstChargeDate: FIRST_CHARGE_DATE_AFTER_BETA, dueDate: FIRST_CHARGE_DATE_AFTER_BETA, amount: amountOf(PRO, MONTHLY, true) });
      expect(res.json().dueDate).toBe(res.json().firstChargeDate);
    });

    it('should keep the trainer on BETA', async () => {
      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(200);
      expect(storedRow(trainer.trainerId).tier).toBe(BETA);
    });
  });

  describe('a trainer who already has a customer or a checkout', () => {
    it('should reuse the stored Stripe customer', async () => {
      const trainer = seedTrainer(world, { subscription: { tier: FREE, stripeCustomerId: EXISTING_CUSTOMER_ID } });

      await checkout(trainer.userId);

      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(sessionParams().customer).toBe(EXISTING_CUSTOMER_ID);
    });

    it('should expire the open session it replaces so the old link can no longer be paid', async () => {
      const trainer = seedTrainer(world, {
        subscription: { tier: FREE, stripeCustomerId: EXISTING_CUSTOMER_ID, stripeCheckoutSessionId: OLD_SESSION_ID, checkoutPendingSince: new Date(NOW.getTime() - DAY_MS) },
      });
      stripe.state.sessions.set(OLD_SESSION_ID, stripeCheckoutSession({ id: OLD_SESSION_ID, customer: EXISTING_CUSTOMER_ID, trainerId: trainer.trainerId, status: 'open', paymentStatus: 'unpaid' }));

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(200);
      expect(stripe.checkout.sessions.expire.mock.calls.map(([sessionId]) => sessionId)).toEqual([OLD_SESSION_ID]);
      expect(storedRow(trainer.trainerId).stripeCheckoutSessionId).not.toBe(OLD_SESSION_ID);
    });

    it('should refuse a second paid subscription with 409 platformPlan.checkoutAlreadyActive', async () => {
      const trainer = seedStripePaidTrainer(world, stripe, {
        tier: PRO,
        periodStart: new Date(NOW.getTime() - 10 * DAY_MS),
        periodEnd: new Date(NOW.getTime() + 20 * DAY_MS),
      });

      const res = await checkout(trainer.userId, { tier: DIAMOND, billingCycle: MONTHLY });

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ messageCode: 'platformPlan.checkoutAlreadyActive' });
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });
  });

  describe('when Stripe fails (criterion 14)', () => {
    let trainer;

    beforeEach(() => {
      trainer = seedTrainer(world, { subscription: { tier: FREE } });
    });

    it('should answer 502 platformPlan.checkoutFailed in the unified error shape when the session cannot be created', async () => {
      stripe.checkout.sessions.create.mockRejectedValue(stripeApiError(`Invalid API Key provided: ${STRIPE_SECRET_KEY}`));

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual(expect.objectContaining({ error: expect.any(String), messageCode: 'platformPlan.checkoutFailed', message: expect.any(String) }));
    });

    it('should never echo the secret key or the Stripe error text', async () => {
      stripe.checkout.sessions.create.mockRejectedValue(stripeApiError(`Invalid API Key provided: ${STRIPE_SECRET_KEY}`));

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain(STRIPE_SECRET_KEY);
      expect(res.body).not.toContain('Invalid API Key');
    });

    it('should release the checkout claim so the trainer can try again', async () => {
      stripe.checkout.sessions.create.mockRejectedValue(stripeApiError());

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(502);
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: null, stripeCheckoutSessionId: null });
    });

    it('should answer 502 platformPlan.checkoutFailed rather than a null checkoutUrl when Stripe returns a session without a URL', async () => {
      stripe.checkout.sessions.create.mockResolvedValueOnce({ id: 'cs_without_url', object: 'checkout.session', url: null, status: 'open' });

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json().messageCode).toBe('platformPlan.checkoutFailed');
    });

    it('should answer 502 platformPlan.checkoutFailed when the customer cannot be created, without opening a session', async () => {
      stripe.customers.create.mockRejectedValue(stripeApiError());

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(502);
      expect(res.json().messageCode).toBe('platformPlan.checkoutFailed');
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });
  });

  describe('with PLATFORM_BILLING_ENABLED=admins', () => {
    beforeEach(() => {
      enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
    });

    it('should open a Stripe checkout for an admin trainer', async () => {
      const admin = seedAdminTrainer(world, { subscription: { tier: FREE } });

      const res = await checkout(admin.userId);

      expect(res.statusCode).toBe(200);
      expect(stripe.checkout.sessions.create).toHaveBeenCalledOnce();
    });

    it('should answer 404 to a trainer who is not an admin, as with billing off, and never reach Stripe', async () => {
      const plain = seedPlainTrainer(world, { subscription: { tier: FREE } });

      const res = await checkout(plain.userId);

      expect(res.statusCode).toBe(404);
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    });
  });

  describe('with platform billing off', () => {
    it('should answer 404 and never reach Stripe', async () => {
      restoreBillingConfig();
      const trainer = seedTrainer(world, { subscription: { tier: FREE } });

      const res = await checkout(trainer.userId);

      expect(res.statusCode).toBe(404);
      expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: null });
    });
  });

  it('should keep the status ACTIVE of the FREE row while the checkout is open', async () => {
    const trainer = seedTrainer(world, { subscription: { tier: FREE } });

    await checkout(trainer.userId);

    expect(storedRow(trainer.trainerId)).toMatchObject({ status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE, stripeCheckoutSessionId: expect.any(String) });
  });
});
