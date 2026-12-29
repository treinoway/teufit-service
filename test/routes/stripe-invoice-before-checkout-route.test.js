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
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS } from '../../src/constants/stripe-billing.js';
import { BETA_END_DATE, DAY_MS, activeStudentIds, enableBilling, restoreBillingConfig, seedStudent, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  restoreStripeConfig,
  signedWebhook,
  stripeCheckoutSession,
  stripeEvent,
  stripeIdsOf,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { ORPHAN_PAYMENT } = PLATFORM_BILLING_LOG_EVENTS;
const { EVENT_NOT_READY } = STRIPE_ERRORS;
const SECOND_MS = 1000;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_END = new Date(NOW.getTime() + 30 * DAY_MS);
const CHECKOUT_OPENED_AT = new Date(NOW.getTime() - 5 * 60 * SECOND_MS);
const BEFORE_CHECKOUT_OPENED = new Date(CHECKOUT_OPENED_AT.getTime() - SECOND_MS);
const LATER_IN_THE_INVOICE_SECOND = new Date(NOW.getTime() + 750);
const CANCEL_URL = '/trainer/platform-plan/cancel';
const INCOMPLETE_STATUS = 'incomplete';
const ACTIVE_STATUS = 'active';
const OTHER_TRAINER_KEY = 'b';
const STARTER_STUDENT_CAP = 10;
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

// Seeds a FREE trainer whose checkout was just paid at Stripe: open row, subscription, its first invoice and the session.
function seedPaidCheckout(world, stripe, { tier = PRO, rowSpec = {}, subscriptionSpec = {}, invoiceSpec = {} } = {}) {
  const ids = stripeIdsOf('a');
  const trainer = seedTrainer(world, {
    subscription: {
      tier: FREE,
      stripeCustomerId: ids.customerId,
      stripeCheckoutSessionId: ids.checkoutSessionId,
      checkoutPendingSince: CHECKOUT_OPENED_AT,
      billingCycle: MONTHLY,
      priceAmount: amountOf(tier),
      ...rowSpec,
    },
  });
  const billed = { customer: ids.customerId, tier, periodStart: NOW, periodEnd: PERIOD_END, trainerId: trainer.trainerId };
  const subscription = stripeSubscription({ ...billed, id: ids.stripeSubscriptionId, latestInvoice: ids.firstInvoiceId, ...subscriptionSpec });
  const invoice = stripeInvoice({
    ...billed,
    id: ids.firstInvoiceId,
    subscription: ids.stripeSubscriptionId,
    amount: Math.round(amountOf(tier) * 100),
    billingReason: STRIPE_BILLING_REASONS.CREATE,
    paymentIntent: ids.firstPaymentIntentId,
    paidAt: NOW,
    ...invoiceSpec,
  });
  stripe.state.subscriptions.set(subscription.id, subscription);
  stripe.state.invoices.set(invoice.id, invoice);
  const session = stripeCheckoutSession({
    id: ids.checkoutSessionId,
    subscription: ids.stripeSubscriptionId,
    customer: ids.customerId,
    trainerId: trainer.trainerId,
    invoice: ids.firstInvoiceId,
  });
  return {
    ...trainer,
    ...ids,
    subscription,
    invoice,
    completed: stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, session),
    invoicePaid: stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice),
  };
}

describe('Stripe webhooks: invoice.paid delivered before checkout.session.completed', () => {
  let app;
  let stripe;
  let world;
  let logError;

  const post = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const cancel = (userId) => {
    const token = app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    return app.inject({ method: 'POST', url: CANCEL_URL, headers: { authorization: `Bearer ${token}` } });
  };
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const storedPayments = () => world.rows('platformSubscriptionPayment');
  const recordedEventIds = () =>
    world
      .rows('stripeWebhookEvent')
      .map((event) => event.id)
      .sort();
  const orphanLogs = () => logError.mock.calls.map(([context]) => context).filter((context) => context?.event === ORPHAN_PAYMENT);

  const expectLinkedOnce = (pending) => {
    expect(storedRow(pending.trainerId)).toMatchObject({
      tier: PRO,
      status: ACTIVE,
      billingCycle: MONTHLY,
      priceAmount: amountOf(PRO),
      stripeCustomerId: pending.customerId,
      stripeSubscriptionId: pending.stripeSubscriptionId,
      stripeCheckoutSessionId: null,
      checkoutPendingSince: null,
      currentPeriodStart: NOW,
      currentPeriodEnd: PERIOD_END,
    });
    const payments = storedPayments();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      subscriptionId: storedRow(pending.trainerId).id,
      stripeInvoiceId: pending.firstInvoiceId,
      stripePaymentIntentId: pending.firstPaymentIntentId,
      status: CONFIRMED,
      tier: PRO,
      billingCycle: MONTHLY,
      isUpgrade: false,
      paidAt: NOW,
    });
    expect(Number(payments[0].amount)).toBe(amountOf(PRO));
    expect(orphanLogs()).toEqual([]);
  };

  const expectNotReady = (res) => {
    expect(res.statusCode).toBe(EVENT_NOT_READY.status);
    expect(res.json()).toMatchObject({ error: EVENT_NOT_READY.code, messageCode: EVENT_NOT_READY.messageCode });
    expect(storedPayments()).toEqual([]);
    expect(recordedEventIds()).toEqual([]);
    expect(orphanLogs()).toEqual([]);
  };

  const duringNextSubscriptionRead = (meanwhile) => {
    const retrieve = stripe.subscriptions.retrieve.getMockImplementation();
    const ran = vi.fn(meanwhile);
    stripe.subscriptions.retrieve.mockImplementationOnce(async (...args) => {
      await ran();
      return retrieve(...args);
    });
    return ran;
  };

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
    logError = vi.spyOn(app.log, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    logError.mockRestore();
    vi.useRealTimers();
    restoreBillingConfig();
  });

  it('should log an orphan payment through the spied logger when no row knows the customer of the invoice', async () => {
    const pending = seedPaidCheckout(world, stripe, { rowSpec: { stripeCustomerId: null } });

    const res = await post(pending.invoicePaid);

    expect(res.statusCode).toBe(200);
    expect(orphanLogs()).toEqual([expect.objectContaining({ invoiceId: pending.firstInvoiceId })]);
  });

  describe('invoice.paid links the checkout itself', () => {
    it('should answer 200, link the PRO plan and record one CONFIRMED payment and the event', async () => {
      const pending = seedPaidCheckout(world, stripe);

      const res = await post(pending.invoicePaid);

      expect(res.statusCode).toBe(200);
      expectLinkedOnce(pending);
      expect(recordedEventIds()).toEqual([pending.invoicePaid.id]);
    });

    it('should link when the invoice was created in the same second the checkout opened', async () => {
      const pending = seedPaidCheckout(world, stripe, { rowSpec: { checkoutPendingSince: LATER_IN_THE_INVOICE_SECOND } });

      const res = await post(pending.invoicePaid);

      expect(res.statusCode).toBe(200);
      expectLinkedOnce(pending);
    });

    it('should pause the students above the cap of the bought STARTER plan', async () => {
      const pending = seedPaidCheckout(world, stripe, { tier: STARTER });
      for (let index = 0; index <= STARTER_STUDENT_CAP; index += 1) seedStudent(world, pending.trainerId, `student-${index}`);

      const res = await post(pending.invoicePaid);

      expect(res.statusCode).toBe(200);
      expect(storedRow(pending.trainerId).tier).toBe(STARTER);
      expect(activeStudentIds(world, pending.trainerId)).toHaveLength(STARTER_STUDENT_CAP);
    });
  });

  describe('both events in sequence', () => {
    it('should leave the row and its payment untouched when checkout.session.completed arrives after invoice.paid', async () => {
      const pending = seedPaidCheckout(world, stripe);
      const first = await post(pending.invoicePaid);
      expect(first.statusCode).toBe(200);
      const linkedRow = storedRow(pending.trainerId);

      const second = await post(pending.completed);

      expect(second.statusCode).toBe(200);
      expect(storedRow(pending.trainerId)).toEqual(linkedRow);
      expectLinkedOnce(pending);
    });

    it.each([
      ['invoice.paid then checkout.session.completed', ['invoicePaid', 'completed']],
      ['checkout.session.completed then invoice.paid', ['completed', 'invoicePaid']],
    ])('should reach the same end state for %s, each delivered twice', async (_order, order) => {
      const pending = seedPaidCheckout(world, stripe);
      const statuses = [];

      for (const name of [...order, ...order]) statuses.push((await post(pending[name])).statusCode);

      expect(statuses).toEqual([200, 200, 200, 200]);
      expectLinkedOnce(pending);
      expect(recordedEventIds()).toEqual([pending.completed.id, pending.invoicePaid.id].sort());
    });
  });

  describe('invoice.paid that must not link the open checkout', () => {
    it.each([
      ['its metadata has no trainerId', { invoiceSpec: { trainerId: null } }],
      ['its metadata names another trainer', { invoiceSpec: { trainerId: `trainer-${OTHER_TRAINER_KEY}` } }],
      ['it bills a renewal', { invoiceSpec: { billingReason: STRIPE_BILLING_REASONS.CYCLE } }],
      ['it bills a subscription update', { invoiceSpec: { billingReason: STRIPE_BILLING_REASONS.UPDATE } }],
      ['it was created before the checkout opened', { invoiceSpec: { periodStart: BEFORE_CHECKOUT_OPENED } }],
      ['the row was claimed but holds no session yet', { rowSpec: { stripeCheckoutSessionId: null } }],
      ['the Stripe subscription is still incomplete', { subscriptionSpec: { status: INCOMPLETE_STATUS } }],
    ])('should answer 503 and store nothing when %s', async (_reason, spec) => {
      const pending = seedPaidCheckout(world, stripe, spec);
      const other = seedTrainer(world, { key: OTHER_TRAINER_KEY });
      const rowBefore = storedRow(pending.trainerId);
      const otherRowBefore = storedRow(other.trainerId);

      const res = await post(pending.invoicePaid);

      expectNotReady(res);
      expect(storedRow(pending.trainerId)).toEqual(rowBefore);
      expect(storedRow(other.trainerId)).toEqual(otherRowBefore);
    });

    it('should link on the redelivery of the same event once the incomplete subscription is active', async () => {
      const pending = seedPaidCheckout(world, stripe, { subscriptionSpec: { status: INCOMPLETE_STATUS } });
      expectNotReady(await post(pending.invoicePaid));
      stripe.state.subscriptions.set(pending.stripeSubscriptionId, { ...pending.subscription, status: ACTIVE_STATUS });

      const redelivered = await post(pending.invoicePaid);

      expect(redelivered.statusCode).toBe(200);
      expectLinkedOnce(pending);
    });
  });

  describe('both events at the same time', () => {
    it.each([
      ['checkout.session.completed commits while invoice.paid reads Stripe', 'invoicePaid', 'completed'],
      ['invoice.paid commits while checkout.session.completed reads Stripe', 'completed', 'invoicePaid'],
    ])('should answer 200 to both and store one payment when %s', async (_race, slow, fast) => {
      const pending = seedPaidCheckout(world, stripe);
      const fastDelivery = duringNextSubscriptionRead(() => post(pending[fast]));

      const slowRes = await post(pending[slow]);

      expect(slowRes.statusCode).toBe(200);
      expect(fastDelivery).toHaveBeenCalledOnce();
      expect((await fastDelivery.mock.results[0].value).statusCode).toBe(200);
      expectLinkedOnce(pending);
      expect(recordedEventIds()).toEqual([pending.completed.id, pending.invoicePaid.id].sort());
    });

    it('should still record the payment when checkout.session.completed linked with the invoice open while invoice.paid reads Stripe', async () => {
      const pending = seedPaidCheckout(world, stripe);
      const paymentsAfterCompleted = [];
      const completedDelivery = duringNextSubscriptionRead(async () => {
        stripe.state.invoices.set(pending.firstInvoiceId, { ...pending.invoice, status: 'open', amount_paid: 0 });
        const res = await post(pending.completed);
        paymentsAfterCompleted.push(...storedPayments());
        stripe.state.invoices.set(pending.firstInvoiceId, pending.invoice);
        return res;
      });

      const res = await post(pending.invoicePaid);

      expect(res.statusCode).toBe(200);
      expect(completedDelivery).toHaveBeenCalledOnce();
      expect((await completedDelivery.mock.results[0].value).statusCode).toBe(200);
      expect(paymentsAfterCompleted).toEqual([]);
      expectLinkedOnce(pending);
    });

    it('should not report an orphan when checkout.session.completed commits between the two row lookups of invoice.paid', async () => {
      const pending = seedPaidCheckout(world, stripe);
      const model = world.prisma.platformSubscription;
      const findUnique = model.findUnique;
      const completedStatuses = [];
      const lookup = vi.spyOn(model, 'findUnique').mockImplementation(async (args) => {
        const found = await findUnique(args);
        const isFirstLookup = args.where.stripeSubscriptionId === pending.stripeSubscriptionId && completedStatuses.length === 0;
        if (isFirstLookup) {
          expect(found).toBeNull();
          completedStatuses.push((await post(pending.completed)).statusCode);
        }
        return found;
      });

      const res = await post(pending.invoicePaid).finally(() => lookup.mockRestore());

      expect(completedStatuses).toEqual([200]);
      expect(res.statusCode).toBe(200);
      expectLinkedOnce(pending);
    });

    it('should answer 503 and store nothing when the session is released from the row while invoice.paid reads Stripe', async () => {
      const pending = seedPaidCheckout(world, stripe);
      const release = duringNextSubscriptionRead(() =>
        world.prisma.platformSubscription.updateMany({
          where: { trainerId: pending.trainerId },
          data: { stripeCheckoutSessionId: null, checkoutPendingSince: null, billingCycle: null, priceAmount: null, founderPricing: false },
        }),
      );

      const res = await post(pending.invoicePaid);

      expect(release).toHaveBeenCalledOnce();
      expectNotReady(res);
      expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null, stripeCheckoutSessionId: null, checkoutPendingSince: null });
    });
  });

  it('should keep the plan FREE and the payment REFUNDED when checkout.session.completed arrives after the linked plan was cancelled with refund', async () => {
    const pending = seedPaidCheckout(world, stripe);
    expect((await post(pending.invoicePaid)).statusCode).toBe(200);
    const cancelled = await cancel(pending.userId);
    expect(cancelled.json()).toEqual({ cancelAtPeriodEnd: false, refunded: true });

    const late = await post(pending.completed);

    expect(late.statusCode).toBe(200);
    expect(storedRow(pending.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    expect(storedPayments().map((payment) => payment.status)).toEqual([REFUNDED]);
    expect(orphanLogs()).toEqual([]);
    expect(recordedEventIds()).toContain(pending.completed.id);
  });
});
