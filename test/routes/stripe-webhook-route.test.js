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
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  PRORATION,
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  hostedInvoiceUrlOf,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeApiError,
  stripeCharge,
  stripeCheckoutSession,
  stripeDispute,
  stripeEvent,
  stripeIdsOf,
  stripeInvoice,
  stripeRefund,
  stripeSubscription,
  subscriptionItemIdOf,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_END = new Date('2027-01-20T15:00:00.000Z');
const TRIAL_END = new Date('2027-03-17T12:00:00.000Z');
const TRIAL_PERIOD_END = new Date('2027-04-17T12:00:00.000Z');
const CHECKOUT_OPENED_AT = new Date(NOW.getTime() - 5 * 60 * 1000);
const WRONG_SECRET = 'whsec_somebody_else';
const OTHER_SUBSCRIPTION_ID = 'sub_replaced_long_ago';
const OTHER_SESSION_ID = 'cs_replaced_long_ago';
const RENEWAL_INVOICE_ID = 'in_renewal_a';
const RENEWAL_PAYMENT_INTENT_ID = 'pi_renewal_a';
const UPGRADE_INVOICE_ID = 'in_upgrade_a';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_upgrade_a';
const UPGRADE_CHARGE_ID = 'ch_upgrade_a';
const UPGRADE_AMOUNT_CENTS = 3517;
const UNKNOWN_EVENT_TYPE = 'customer.created';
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

// Seeds a FREE (or BETA) trainer whose Stripe checkout is open, and the subscription and first invoice Stripe holds once it is paid.
function seedPendingCheckout(world, stripe, { key = 'a', tier = FREE, saved = true, stripeSubscription: subscriptionSpec = {}, invoice: invoiceSpec = {} } = {}) {
  const ids = stripeIdsOf(key);
  const trainer = seedTrainer(world, {
    key,
    subscription: {
      tier,
      stripeCustomerId: ids.customerId,
      stripeCheckoutSessionId: saved ? ids.checkoutSessionId : null,
      checkoutPendingSince: CHECKOUT_OPENED_AT,
      billingCycle: MONTHLY,
      priceAmount: amountOf(PRO, MONTHLY, tier === BETA),
      founderPricing: tier === BETA,
    },
  });
  const subscription = stripeSubscription({
    id: ids.stripeSubscriptionId,
    customer: ids.customerId,
    tier: PRO,
    founder: tier === BETA,
    periodStart: NOW,
    periodEnd: PERIOD_END,
    trainerId: trainer.trainerId,
    ...subscriptionSpec,
  });
  const invoice = stripeInvoice({
    id: ids.firstInvoiceId,
    subscription: ids.stripeSubscriptionId,
    customer: ids.customerId,
    tier: PRO,
    amount: Math.round(amountOf(PRO, MONTHLY) * 100),
    billingReason: STRIPE_BILLING_REASONS.CREATE,
    paymentIntent: ids.firstPaymentIntentId,
    periodStart: NOW,
    periodEnd: PERIOD_END,
    paidAt: NOW,
    ...invoiceSpec,
  });
  stripe.state.subscriptions.set(subscription.id, subscription);
  stripe.state.invoices.set(invoice.id, invoice);
  const session = stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId: trainer.trainerId });
  return { ...trainer, ...ids, subscription, invoice, session };
}

describe('POST /webhooks/stripe', () => {
  let app;
  let stripe;
  let world;

  const post = (event, options) => {
    const { payload, headers } = signedWebhook(event, options);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (method, url, userId, payload) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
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

  describe('signature (criterion 5)', () => {
    let pending;

    beforeEach(() => {
      pending = seedPendingCheckout(world, stripe);
    });

    it('should answer 400 in the unified error shape without a Stripe-Signature header and change nothing', async () => {
      const { payload } = signedWebhook(completed(pending));

      const res = await app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers: { 'content-type': 'application/json' }, payload });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toEqual(expect.objectContaining({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) }));
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: CHECKOUT_OPENED_AT });
      expect(world.rows('stripeWebhookEvent')).toEqual([]);
    });

    it('should answer 400 for a payload signed with another secret', async () => {
      const res = await post(completed(pending), { secret: WRONG_SECRET });

      expect(res.statusCode).toBe(400);
      expect(storedRow(pending.trainerId).tier).toBe(FREE);
    });

    it('should answer 400 when the body was changed after signing', async () => {
      const { headers } = signedWebhook(completed(pending));
      const forged = JSON.stringify({ ...completed(pending), id: 'evt_forged' });

      const res = await app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload: forged });

      expect(res.statusCode).toBe(400);
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });

    it('should verify the raw body as sent: a pretty-printed signed payload is accepted', async () => {
      const res = await post(completed(pending), { indent: 2 });

      expect(res.statusCode).toBe(200);
      expect(storedRow(pending.trainerId).stripeSubscriptionId).toBe(pending.stripeSubscriptionId);
    });

    it('should answer 200 to a signed event type it does not handle and change nothing', async () => {
      const res = await post(stripeEvent(UNKNOWN_EVENT_TYPE, { id: pending.customerId, object: 'customer' }));

      expect(res.statusCode).toBe(200);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: CHECKOUT_OPENED_AT });
    });

    it('should keep the JSON parser of the other routes', async () => {
      const res = await call('POST', '/trainer/platform-plan/change', pending.userId, { tier: 'NOT_A_TIER' });

      expect(res.statusCode).toBe(400);
      expect(res.json().messageCode).toBe('validation.failed');
    });
  });

  describe('first payment of a checkout (criterion 4)', () => {
    let pending;

    beforeEach(() => {
      pending = seedPendingCheckout(world, stripe);
    });

    it('should make the plan PRO and ACTIVE from the subscription Stripe holds, after checkout.session.completed then invoice.paid', async () => {
      expect((await post(completed(pending))).statusCode).toBe(200);
      expect((await post(invoicePaid(pending.invoice))).statusCode).toBe(200);

      expect(storedRow(pending.trainerId)).toMatchObject({
        tier: PRO,
        status: ACTIVE,
        billingCycle: MONTHLY,
        priceAmount: amountOf(PRO, MONTHLY),
        currentPeriodStart: NOW,
        currentPeriodEnd: PERIOD_END,
        checkoutPendingSince: null,
        stripeSubscriptionId: pending.stripeSubscriptionId,
        stripeCustomerId: pending.customerId,
      });
    });

    it('should retrieve the subscription from Stripe instead of trusting the event', async () => {
      await post(completed(pending));

      expect(stripe.subscriptions.retrieve.mock.calls.map(([id]) => id)).toContain(pending.stripeSubscriptionId);
    });

    it('should record one CONFIRMED card payment per invoice with the hosted invoice URL', async () => {
      await post(completed(pending));
      await post(invoicePaid(pending.invoice));

      const payments = storedPayments();
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        stripeInvoiceId: pending.firstInvoiceId,
        stripePaymentIntentId: pending.firstPaymentIntentId,
        billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
        invoiceUrl: hostedInvoiceUrlOf(pending.firstInvoiceId),
        status: CONFIRMED,
        tier: PRO,
        paidAt: expect.any(Date),
      });
      expect(Number(payments[0].amount)).toBe(amountOf(PRO, MONTHLY));
    });

    it('should reach the same state when invoice.paid comes first and Stripe redelivers it after the session', async () => {
      await post(invoicePaid(pending.invoice));
      await post(completed(pending));
      const redelivered = await post(invoicePaid(pending.invoice));

      expect(redelivered.statusCode).toBe(200);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, checkoutPendingSince: null });
      expect(storedPayments()).toHaveLength(1);
    });

    it('should change nothing when the same events are delivered twice', async () => {
      const sessionEvent = completed(pending);
      const paidEvent = invoicePaid(pending.invoice);
      await post(sessionEvent);
      await post(paidEvent);
      const rowAfterFirstDelivery = storedRow(pending.trainerId);
      const retrievesAfterFirstDelivery = stripe.subscriptions.retrieve.mock.calls.length;

      const replays = [await post(sessionEvent), await post(paidEvent)];

      expect(replays.map((res) => res.statusCode)).toEqual([200, 200]);
      expect(storedRow(pending.trainerId)).toEqual(rowAfterFirstDelivery);
      expect(storedPayments()).toHaveLength(1);
      expect(stripe.subscriptions.retrieve.mock.calls.length).toBe(retrievesAfterFirstDelivery);
    });

    it('should remember each processed event by its id and type', async () => {
      const sessionEvent = completed(pending);

      await post(sessionEvent);

      expect(world.rows('stripeWebhookEvent')).toEqual([expect.objectContaining({ id: sessionEvent.id, type: STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, processedAt: expect.any(Date) })]);
    });

    it('should answer the plan as paid by card, with no checkout pending and the guarantee open', async () => {
      await post(completed(pending));
      await post(invoicePaid(pending.invoice));

      const res = await call('GET', '/trainer/platform-plan', pending.userId);

      expect(res.json()).toMatchObject({
        tier: PRO,
        checkoutPending: false,
        paymentMethod: { billingType: ASAAS_BILLING_TYPES.CREDIT_CARD },
        guarantee: { eligible: true },
      });
    });

    it('should list the payment with its hosted invoice URL', async () => {
      await post(completed(pending));
      await post(invoicePaid(pending.invoice));

      const res = await call('GET', '/trainer/platform-plan/payments', pending.userId);

      expect(JSON.stringify(res.json())).toContain(hostedInvoiceUrlOf(pending.firstInvoiceId));
    });
  });

  describe('an event Stripe must retry', () => {
    it('should answer non-2xx, record nothing and keep the plan when the session arrives before the checkout row is saved', async () => {
      const pending = seedPendingCheckout(world, stripe, { saved: false });

      const res = await post(completed(pending));

      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(world.rows('stripeWebhookEvent')).toEqual([]);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    });

    it('should apply the same event once the row was saved and Stripe retries', async () => {
      const pending = seedPendingCheckout(world, stripe, { saved: false });
      const sessionEvent = completed(pending);
      await post(sessionEvent);
      await world.prisma.platformSubscription.updateMany({ where: { trainerId: pending.trainerId }, data: { stripeCheckoutSessionId: pending.checkoutSessionId } });

      const retry = await post(sessionEvent);

      expect(retry.statusCode).toBe(200);
      expect(storedRow(pending.trainerId).stripeSubscriptionId).toBe(pending.stripeSubscriptionId);
    });

    it('should answer non-2xx and not mark the event processed when Stripe cannot be read', async () => {
      const pending = seedPendingCheckout(world, stripe);
      stripe.subscriptions.retrieve.mockRejectedValueOnce(stripeApiError());

      const res = await post(completed(pending));

      expect(stripe.subscriptions.retrieve).toHaveBeenCalled();
      expect(res.statusCode).toBeGreaterThanOrEqual(500);
      expect(world.rows('stripeWebhookEvent')).toEqual([]);
      expect(storedRow(pending.trainerId).checkoutPendingSince).toEqual(CHECKOUT_OPENED_AT);
    });
  });

  describe('BETA checkout with a trial until the first charge (criterion 3)', () => {
    let pending;

    beforeEach(() => {
      pending = seedPendingCheckout(world, stripe, {
        tier: BETA,
        stripeSubscription: { status: 'trialing', trialEnd: TRIAL_END, periodStart: NOW, periodEnd: TRIAL_END },
        invoice: { amount: 0, periodEnd: TRIAL_END },
      });
    });

    it('should keep BETA with the bought tier pending once the trial subscription exists', async () => {
      await post(completed(pending));

      expect(storedRow(pending.trainerId)).toMatchObject({
        tier: BETA,
        pendingTier: PRO,
        checkoutPendingSince: null,
        stripeSubscriptionId: pending.stripeSubscriptionId,
      });
    });

    it('should record no payment for the zero invoice that opens the trial', async () => {
      await post(completed(pending));
      await post(invoicePaid(pending.invoice));

      expect(storedPayments()).toEqual([]);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: BETA, stripeSubscriptionId: pending.stripeSubscriptionId });
    });

    it('should start the paid PRO plan when the first real invoice is paid at the end of the trial', async () => {
      await post(completed(pending));
      vi.setSystemTime(new Date(TRIAL_END.getTime() + 60 * 1000));
      stripe.state.subscriptions.set(
        pending.stripeSubscriptionId,
        stripeSubscription({ id: pending.stripeSubscriptionId, customer: pending.customerId, tier: PRO, founder: true, periodStart: TRIAL_END, periodEnd: TRIAL_PERIOD_END, trainerId: pending.trainerId }),
      );
      const firstCharge = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: pending.stripeSubscriptionId,
        customer: pending.customerId,
        tier: PRO,
        founder: true,
        amount: Math.round(amountOf(PRO, MONTHLY, true) * 100),
        paymentIntent: RENEWAL_PAYMENT_INTENT_ID,
        periodStart: TRIAL_END,
        periodEnd: TRIAL_PERIOD_END,
        paidAt: TRIAL_END,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, firstCharge);

      await post(invoicePaid(firstCharge));

      expect(storedRow(pending.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null, priceAmount: amountOf(PRO, MONTHLY, true), founderPricing: true });
      expect(storedPayments()).toHaveLength(1);
    });
  });

  describe('checkout.session.expired (criterion 6)', () => {
    let pending;

    beforeEach(() => {
      pending = seedPendingCheckout(world, stripe);
    });

    it('should clear the open checkout of the row', async () => {
      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_EXPIRED, { ...pending.session, status: 'expired', payment_status: 'unpaid', subscription: null }));

      expect(res.statusCode).toBe(200);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: null, stripeCheckoutSessionId: null });
    });

    it('should let the trainer open a new checkout with the same customer', async () => {
      await post(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_EXPIRED, { ...pending.session, status: 'expired', payment_status: 'unpaid', subscription: null }));

      const res = await call('POST', '/trainer/platform-plan/checkout', pending.userId, { tier: PRO, billingCycle: MONTHLY });

      expect(res.statusCode).toBe(200);
      expect(stripe.customers.create).not.toHaveBeenCalled();
      expect(stripe.checkout.sessions.create.mock.calls[0][0].customer).toBe(pending.customerId);
    });

    it('should leave the row alone when an older session it no longer holds expires', async () => {
      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_EXPIRED, { ...pending.session, id: OTHER_SESSION_ID, status: 'expired', subscription: null }));

      expect(res.statusCode).toBe(200);
      expect(storedRow(pending.trainerId)).toMatchObject({ checkoutPendingSince: CHECKOUT_OPENED_AT, stripeCheckoutSessionId: pending.checkoutSessionId });
    });
  });

  describe('renewals, failures and the end of the subscription (criterion 11)', () => {
    let paid;
    let failedRenewal;

    beforeEach(() => {
      paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 31 * DAY_MS), periodEnd: NOW, paidAt: new Date(NOW.getTime() - 31 * DAY_MS) });
      failedRenewal = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: PRO,
        amount: Math.round(amountOf(PRO, MONTHLY) * 100),
        status: 'open',
        periodStart: NOW,
        periodEnd: PERIOD_END,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, failedRenewal);
    });

    const paymentFailed = () => stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAYMENT_FAILED, failedRenewal);
    const recoverRenewal = () => {
      const paidRenewal = { ...failedRenewal, status: 'paid', amount_paid: failedRenewal.amount_due, amount_remaining: 0, payments: { object: 'list', data: [{ object: 'invoice_payment', status: 'paid', payment: { type: 'payment_intent', payment_intent: RENEWAL_PAYMENT_INTENT_ID } }] } };
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, paidRenewal);
      stripe.state.subscriptions.set(
        paid.stripeSubscriptionId,
        stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: NOW, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
      );
      return paidRenewal;
    };

    it('should put the plan PAST_DUE when a renewal payment fails', async () => {
      stripe.state.subscriptions.get(paid.stripeSubscriptionId).status = 'past_due';

      await post(paymentFailed());

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, status: PAST_DUE, pastDueSince: NOW });
    });

    it('should keep the first pastDueSince when Stripe retries and fails again', async () => {
      await post(paymentFailed());
      vi.setSystemTime(new Date(NOW.getTime() + 3 * DAY_MS));

      await post(paymentFailed());

      expect(storedRow(paid.trainerId).pastDueSince).toEqual(NOW);
    });

    it('should move the plan to FREE when Stripe gives up and deletes the subscription', async () => {
      await post(paymentFailed());
      stripe.state.subscriptions.get(paid.stripeSubscriptionId).status = 'canceled';

      await post(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, stripe.state.subscriptions.get(paid.stripeSubscriptionId)));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, status: ACTIVE, pastDueSince: null, stripeSubscriptionId: null });
    });

    it('should put the plan back to ACTIVE when a later retry is paid', async () => {
      await post(paymentFailed());
      const paidRenewal = recoverRenewal();

      await post(invoicePaid(paidRenewal));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, pastDueSince: null, currentPeriodStart: NOW, currentPeriodEnd: PERIOD_END });
      expect(world.rows('platformSubscriptionPayment', { stripeInvoiceId: RENEWAL_INVOICE_ID })).toHaveLength(1);
    });

    it('should ignore a payment failure delivered after the invoice was paid (older event after newer)', async () => {
      const paidRenewal = recoverRenewal();
      await post(invoicePaid(paidRenewal));

      const res = await post(paymentFailed());

      expect(res.statusCode).toBe(200);
      expect(world.rows('platformSubscriptionPayment', { stripeInvoiceId: RENEWAL_INVOICE_ID })).toHaveLength(1);
      expect(storedRow(paid.trainerId)).toMatchObject({ status: ACTIVE, pastDueSince: null });
    });

    it('should leave the plan alone when a subscription it no longer holds is deleted', async () => {
      stripe.state.subscriptions.set(
        OTHER_SUBSCRIPTION_ID,
        stripeSubscription({ id: OTHER_SUBSCRIPTION_ID, customer: paid.customerId, tier: PRO, status: 'canceled', periodStart: NOW, periodEnd: PERIOD_END }),
      );

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, stripe.state.subscriptions.get(OTHER_SUBSCRIPTION_ID)));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, stripeSubscriptionId: paid.stripeSubscriptionId });
    });
  });

  describe('customer.subscription.updated reads the current subscription', () => {
    let paid;

    beforeEach(() => {
      paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 10 * DAY_MS), periodEnd: PERIOD_END });
    });

    it('should keep cancelAtPeriodEnd false when the event says true but Stripe no longer does', async () => {
      const stalePayload = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), cancel_at_period_end: true };

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, stalePayload));

      expect(res.statusCode).toBe(200);
      expect(stripe.subscriptions.retrieve.mock.calls.map(([id]) => id)).toContain(paid.stripeSubscriptionId);
      expect(storedRow(paid.trainerId).cancelAtPeriodEnd).toBe(false);
    });

    it('should store cancelAtPeriodEnd true when Stripe holds a scheduled cancellation', async () => {
      stripe.state.subscriptions.get(paid.stripeSubscriptionId).cancel_at_period_end = true;
      const stalePayload = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), cancel_at_period_end: false };

      await post(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, stalePayload));

      expect(storedRow(paid.trainerId).cancelAtPeriodEnd).toBe(true);
    });
  });

  describe('refunds and disputes made outside the app (criterion 12)', () => {
    const refundedCharge = (paid) => stripeCharge({ id: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount: Math.round(paid.amount * 100), amountRefunded: Math.round(paid.amount * 100), refunded: true, customer: paid.customerId });

    it('should move the plan to FREE, mark the payment REFUNDED and cancel the Stripe subscription when the current payment is refunded', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 2 * DAY_MS), periodEnd: PERIOD_END });
      stripe.state.charges.set(paid.firstChargeId, refundedCharge(paid));

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, refundedCharge(paid)));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
      expect(world.row('platformSubscriptionPayment', { stripePaymentIntentId: paid.firstPaymentIntentId }).status).toBe(REFUNDED);
      expect(stripe.subscriptions.cancel.mock.calls.map(([id]) => id)).toEqual([paid.stripeSubscriptionId]);
    });

    it('should mark the payment CONFIRMED again, without giving the plan back, when the bank returns the refund', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 2 * DAY_MS), periodEnd: PERIOD_END });
      const charge = refundedCharge(paid);
      stripe.state.charges.set(paid.firstChargeId, charge);
      await post(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, charge));
      const refund = stripeRefund({ id: 're_returned_a', charge: charge.id, paymentIntent: charge.payment_intent, amount: charge.amount, status: 'failed', failureReason: 'expired_or_canceled_card' });
      stripe.state.refunds.set(refund.id, refund);

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, refund));

      expect(res.statusCode).toBe(200);
      expect(world.row('platformSubscriptionPayment', { stripePaymentIntentId: paid.firstPaymentIntentId }).status).toBe(CONFIRMED);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    });

    it('should keep the plan when the charge was only partly refunded', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 2 * DAY_MS), periodEnd: PERIOD_END });
      const partial = { ...refundedCharge(paid), refunded: false, amount_refunded: 100 };
      stripe.state.charges.set(paid.firstChargeId, partial);

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, partial));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId).tier).toBe(PRO);
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('should keep the tier when the refunded payment paid a previous period', async () => {
      const paid = seedStripePaidTrainer(world, stripe, {
        tier: PRO,
        periodStart: new Date(NOW.getTime() - 2 * DAY_MS),
        periodEnd: PERIOD_END,
        payment: { dueDate: new Date(NOW.getTime() - 33 * DAY_MS), paidAt: new Date(NOW.getTime() - 33 * DAY_MS) },
      });
      stripe.state.charges.set(paid.firstChargeId, refundedCharge(paid));

      const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, refundedCharge(paid)));

      expect(res.statusCode).toBe(200);
      expect(world.row('platformSubscriptionPayment', { stripePaymentIntentId: paid.firstPaymentIntentId }).status).toBe(REFUNDED);
      expect(storedRow(paid.trainerId).tier).toBe(PRO);
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('should move the plan to FREE and cancel the subscription when the current payment is disputed', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 2 * DAY_MS), periodEnd: PERIOD_END });

      await post(stripeEvent(STRIPE_EVENT_TYPES.DISPUTE_CREATED, stripeDispute({ id: 'dp_a', charge: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount: Math.round(paid.amount * 100) })));

      expect(storedRow(paid.trainerId).tier).toBe(FREE);
      expect(stripe.subscriptions.cancel.mock.calls.map(([id]) => id)).toEqual([paid.stripeSubscriptionId]);
    });

    it('should undo a refunded upgrade back to the tier and price the period started on, and switch the Stripe price back without proration', async () => {
      const paid = seedStripePaidTrainer(world, stripe, {
        tier: DIAMOND,
        periodStart: new Date(NOW.getTime() - 10 * DAY_MS),
        periodEnd: PERIOD_END,
        payment: { tier: PRO, amount: amountOf(PRO, MONTHLY) },
        subscription: { priceAmount: amountOf(DIAMOND, MONTHLY), upgradedFromTier: PRO, upgradedFromPrice: amountOf(PRO, MONTHLY), upgradePaymentIds: [UPGRADE_INVOICE_ID] },
      });
      world.insert('platformSubscriptionPayment', {
        subscriptionId: paid.subscriptionRowId,
        stripeInvoiceId: UPGRADE_INVOICE_ID,
        stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID,
        amount: UPGRADE_AMOUNT_CENTS / 100,
        billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
        status: CONFIRMED,
        dueDate: new Date(NOW.getTime() - DAY_MS),
        paidAt: new Date(NOW.getTime() - DAY_MS),
        tier: DIAMOND,
        isUpgrade: true,
      });
      const upgradeCharge = stripeCharge({ id: UPGRADE_CHARGE_ID, paymentIntent: UPGRADE_PAYMENT_INTENT_ID, amount: UPGRADE_AMOUNT_CENTS, amountRefunded: UPGRADE_AMOUNT_CENTS, refunded: true, customer: paid.customerId });
      stripe.state.charges.set(UPGRADE_CHARGE_ID, upgradeCharge);

      await post(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, upgradeCharge));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, priceAmount: amountOf(PRO, MONTHLY), upgradedFromTier: null, upgradePaymentIds: [] });
      const [subscriptionId, params] = stripe.subscriptions.update.mock.calls[0];
      expect(subscriptionId).toBe(paid.stripeSubscriptionId);
      expect(params).toEqual(
        expect.objectContaining({
          items: [expect.objectContaining({ id: subscriptionItemIdOf(paid.stripeSubscriptionId), price: priceIdOf(PRO, MONTHLY) })],
          proration_behavior: PRORATION.NONE,
        }),
      );
    });
  });

  describe('POST /webhooks/asaas after the move', () => {
    it('should answer 200 and do nothing, even without the Asaas token', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: new Date(NOW.getTime() - 2 * DAY_MS), periodEnd: PERIOD_END });
      const before = storedRow(paid.trainerId);

      const res = await app.inject({
        method: 'POST',
        url: '/webhooks/asaas',
        headers: { 'content-type': 'application/json' },
        payload: { event: 'SUBSCRIPTION_INACTIVATED', subscription: { id: paid.stripeSubscriptionId } },
      });

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toEqual(before);
    });
  });
});
