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
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS } from '../../src/constants/stripe-billing.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  priceIdOf,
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

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const FOUNDER_WINDOW_END = new Date(NOW.getTime() + 5 * DAY_MS);
const AFTER_FOUNDER_WINDOW = new Date(FOUNDER_WINDOW_END.getTime() + DAY_MS);
const TRIAL_END = new Date('2027-03-17T12:00:00.000Z');
const CHECKOUT_OPENED_AT = new Date(NOW.getTime() - 5 * 60 * 1000);
const CHANGE_URL = '/trainer/platform-plan/change';
const CANCEL_URL = '/trainer/platform-plan/cancel';
const UPGRADE_INVOICE_ID = 'in_upgrade_a';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_upgrade_a';
const UPGRADE_AMOUNT_CENTS = 1867;
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000, subscription_items: [] });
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

// Seeds a FREE (or BETA) trainer whose checkout was just paid at Stripe: open row, subscription, its latest invoice and the session.
function seedPaidCheckout(world, stripe, { tier = FREE, subscriptionSpec = {}, invoiceSpec = {} } = {}) {
  const ids = stripeIdsOf('a');
  const founder = tier === BETA;
  const trainer = seedTrainer(world, {
    subscription: {
      tier,
      stripeCustomerId: ids.customerId,
      stripeCheckoutSessionId: ids.checkoutSessionId,
      checkoutPendingSince: CHECKOUT_OPENED_AT,
      billingCycle: MONTHLY,
      priceAmount: amountOf(PRO, MONTHLY, founder),
      founderPricing: founder,
    },
  });
  const billed = { customer: ids.customerId, tier: PRO, founder, periodStart: NOW, periodEnd: PERIOD_END };
  const subscription = stripeSubscription({ ...billed, id: ids.stripeSubscriptionId, latestInvoice: ids.firstInvoiceId, trainerId: trainer.trainerId, ...subscriptionSpec });
  const invoice = stripeInvoice({
    ...billed,
    id: ids.firstInvoiceId,
    subscription: ids.stripeSubscriptionId,
    amount: Math.round(amountOf(PRO, MONTHLY, founder) * 100),
    billingReason: STRIPE_BILLING_REASONS.CREATE,
    paymentIntent: ids.firstPaymentIntentId,
    paidAt: NOW,
    ...invoiceSpec,
  });
  stripe.state.subscriptions.set(subscription.id, subscription);
  stripe.state.invoices.set(invoice.id, invoice);
  const session = stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId: trainer.trainerId });
  return { ...trainer, ...ids, invoice, session };
}

describe('Stripe webhooks: founder price of a paid upgrade and first payment of a checkout', () => {
  let app;
  let stripe;
  let world;

  const post = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (url, userId, payload) =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
  const changeTo = (userId, tier) => call(CHANGE_URL, userId, { tier });
  const cancel = (userId) => call(CANCEL_URL, userId);
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const storedPayments = () => world.rows('platformSubscriptionPayment');
  const completed = (pending) => stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, pending.session);
  const invoicePaid = (invoice) => stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice);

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

  describe('founder price of an upgrade applied by the invoice.paid webhook', () => {
    const seedPaid = (spec) => seedStripePaidTrainer(world, stripe, { periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
    const subscriptionOn = (paid, tier, founder, overrides = {}) =>
      stripeSubscription({
        id: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier,
        founder,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        trainerId: paid.trainerId,
        latestInvoice: UPGRADE_INVOICE_ID,
        ...overrides,
      });
    const upgradeInvoice = (paid, { tier, founder, status }) =>
      stripeInvoice({
        id: UPGRADE_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier,
        founder,
        amount: UPGRADE_AMOUNT_CENTS,
        status,
        billingReason: STRIPE_BILLING_REASONS.UPDATE,
        paymentIntent: status === 'paid' ? UPGRADE_PAYMENT_INTENT_ID : null,
        periodStart: NOW,
        periodEnd: PERIOD_END,
        paidAt: status === 'paid' ? NOW : null,
      });
    const deliverPaidUpgrade = async (paid, { to, founder }) => {
      const paidInvoice = upgradeInvoice(paid, { tier: to, founder, status: 'paid' });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, paidInvoice);
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, subscriptionOn(paid, to, founder));
      const delivered = await post(invoicePaid(paidInvoice));
      expect(delivered.statusCode).toBe(200);
    };
    const upgradePaidByWebhook = async (paid, { from, to, founderBefore = false }) => {
      const pendingSubscription = subscriptionOn(paid, from, founderBefore, { pendingUpdate: PENDING_UPDATE });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoice(paid, { tier: to, founder: founderBefore, status: 'open' }));
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, pendingSubscription);
      stripe.subscriptions.update.mockResolvedValueOnce(structuredClone(pendingSubscription));
      const change = await changeTo(paid.userId, to);
      expect(change.json()).toMatchObject({ tier: from, pendingTier: to });
      const requestedPrice = stripe.subscriptions.update.mock.calls[0][1].items[0].price;
      await deliverPaidUpgrade(paid, { to, founder: requestedPrice === priceIdOf(to, MONTHLY, true) });
      stripe.subscriptions.update.mockClear();
    };

    it('should store PRO at the list price with founderPricing false when STARTER is upgraded inside the founder window', async () => {
      const paid = seedPaid({ tier: STARTER, subscription: { founderEligibleUntil: FOUNDER_WINDOW_END } });

      await upgradePaidByWebhook(paid, { from: STARTER, to: PRO });

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, priceAmount: amountOf(PRO, MONTHLY), founderPricing: false });
    });

    it('should store founderPricing true when the paid upgrade was already invoiced at the founder price', async () => {
      const paid = seedPaid({
        tier: STARTER,
        subscription: { founderEligibleUntil: FOUNDER_WINDOW_END, pendingTier: PRO, stripePendingInvoiceId: UPGRADE_INVOICE_ID },
      });

      await deliverPaidUpgrade(paid, { to: PRO, founder: true });

      expect(storedRow(paid.trainerId)).toMatchObject({
        tier: PRO,
        pendingTier: null,
        stripePendingInvoiceId: null,
        priceAmount: amountOf(PRO, MONTHLY, true),
        founderPricing: true,
      });
    });

    describe('founder PRO upgraded to DIAMOND', () => {
      let paid;

      beforeEach(async () => {
        paid = seedPaid({ tier: PRO, founder: true, subscription: { founderEligibleUntil: FOUNDER_WINDOW_END } });
        await upgradePaidByWebhook(paid, { from: PRO, to: DIAMOND, founderBefore: true });
      });

      it('should store DIAMOND with the founder price and founderPricing true', () => {
        expect(storedRow(paid.trainerId)).toMatchObject({
          tier: DIAMOND,
          pendingTier: null,
          stripePendingInvoiceId: null,
          priceAmount: amountOf(DIAMOND, MONTHLY, true),
          founderPricing: true,
        });
      });

      it.each([
        ['inside the founder window', NOW],
        ['after the founder window expired', AFTER_FOUNDER_WINDOW],
      ])('should put Stripe back on the DIAMOND founder price when a downgrade is scheduled and undone %s', async (_when, at) => {
        vi.setSystemTime(at);
        const scheduled = await changeTo(paid.userId, PRO);
        expect(scheduled.json()).toMatchObject({ tier: DIAMOND, pendingTier: PRO });
        stripe.subscriptions.update.mockClear();

        const undone = await changeTo(paid.userId, DIAMOND);

        expect(undone.json()).toMatchObject({ tier: DIAMOND, pendingTier: null });
        expect(stripe.subscriptions.update).toHaveBeenCalledOnce();
        expect(stripe.subscriptions.update.mock.calls[0][1].items[0].price).toBe(priceIdOf(DIAMOND, MONTHLY, true));
      });
    });

    it('should leave founderPricing false when a trainer without the founder offer upgrades PRO to DIAMOND', async () => {
      const paid = seedPaid({ tier: PRO });

      await upgradePaidByWebhook(paid, { from: PRO, to: DIAMOND });

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, priceAmount: amountOf(DIAMOND, MONTHLY), founderPricing: false });
    });
  });

  describe('first payment recorded by checkout.session.completed', () => {
    describe('when invoice.paid arrived first and was refused', () => {
      let pending;
      let paidEvent;

      beforeEach(async () => {
        pending = seedPaidCheckout(world, stripe);
        paidEvent = invoicePaid(pending.invoice);
        const early = await post(paidEvent);
        expect(early.statusCode).toBe(STRIPE_ERRORS.EVENT_NOT_READY.status);
        expect(storedPayments()).toEqual([]);
        const linked = await post(completed(pending));
        expect(linked.statusCode).toBe(200);
        expect(storedRow(pending.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, stripeSubscriptionId: pending.stripeSubscriptionId });
      });

      it('should store the CONFIRMED payment of the first invoice without waiting for the redelivery', () => {
        const payments = storedPayments();

        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({
          stripeInvoiceId: pending.firstInvoiceId,
          stripePaymentIntentId: pending.firstPaymentIntentId,
          status: CONFIRMED,
          tier: PRO,
          billingCycle: MONTHLY,
          isUpgrade: false,
          paidAt: NOW,
        });
        expect(Number(payments[0].amount)).toBe(amountOf(PRO, MONTHLY));
      });

      it('should refund the first payment when the trainer cancels before the redelivery', async () => {
        const res = await cancel(pending.userId);

        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ cancelAtPeriodEnd: false, refunded: true });
        expect(stripe.refunds.create.mock.calls.map(([params]) => params)).toEqual([{ payment_intent: pending.firstPaymentIntentId }]);
        expect(storedPayments().map((payment) => payment.status)).toEqual([REFUNDED]);
        expect(storedRow(pending.trainerId).tier).toBe(FREE);
      });

      it('should keep one payment and the same period when Stripe redelivers invoice.paid', async () => {
        const redelivered = await post(paidEvent);

        expect(redelivered.statusCode).toBe(200);
        expect(storedPayments()).toHaveLength(1);
        expect(storedRow(pending.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, currentPeriodStart: NOW, currentPeriodEnd: PERIOD_END });
      });
    });

    it('should store no payment for the paid zero invoice that opens a BETA trial', async () => {
      const pending = seedPaidCheckout(world, stripe, {
        tier: BETA,
        subscriptionSpec: { status: 'trialing', trialEnd: TRIAL_END, periodEnd: TRIAL_END },
        invoiceSpec: { amount: 0, paymentIntent: null, periodEnd: TRIAL_END },
      });

      const res = await post(completed(pending));

      expect(res.statusCode).toBe(200);
      expect(storedPayments()).toEqual([]);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: BETA, pendingTier: PRO, stripeSubscriptionId: pending.stripeSubscriptionId });
    });

    it('should link the plan and store no payment while the latest invoice is still open', async () => {
      const pending = seedPaidCheckout(world, stripe, { invoiceSpec: { status: 'open', paymentIntent: null, paidAt: null } });

      const res = await post(completed(pending));

      expect(res.statusCode).toBe(200);
      expect(storedPayments()).toEqual([]);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: PRO, checkoutPendingSince: null, stripeSubscriptionId: pending.stripeSubscriptionId });
    });

    describe('when the row no longer holds the session', () => {
      const releaseSession = (pending) =>
        world.prisma.platformSubscription.updateMany({
          where: { trainerId: pending.trainerId },
          data: { stripeCheckoutSessionId: null, checkoutPendingSince: null, stripeCustomerId: null },
        });

      it('should store no payment and link nothing when the session was released before the event', async () => {
        const pending = seedPaidCheckout(world, stripe);
        await releaseSession(pending);

        const res = await post(completed(pending));

        expect(res.statusCode).toBe(200);
        expect(storedPayments()).toEqual([]);
        expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
      });

      it('should store no payment and link nothing when the session is released while the event reads Stripe', async () => {
        const pending = seedPaidCheckout(world, stripe);
        const retrieve = stripe.subscriptions.retrieve.getMockImplementation();
        stripe.subscriptions.retrieve.mockImplementationOnce(async (id) => {
          await releaseSession(pending);
          return retrieve(id);
        });

        const res = await post(completed(pending));

        expect(res.statusCode).toBe(200);
        expect(stripe.subscriptions.retrieve).toHaveBeenCalled();
        expect(storedPayments()).toEqual([]);
        expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
      });
    });
  });
});
