import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';
import { ASAAS_BILLING_TYPES, ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  hostedInvoiceUrlOf,
  restoreStripeConfig,
  signedWebhook,
  stripeCheckoutSession,
  stripeEvent,
  stripeIdsOf,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { MONTHLY } = ASAAS_CYCLES;
const WRONG_SECRET = 'whsec_not_ours';
const PERIOD_DAYS = 30;

e2eDescribe('e2e: Stripe webhook round trip (criterion 22)', () => {
  let app;
  let stripe;

  const post = (event, options) => {
    const { payload, headers } = signedWebhook(event, options);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };

  async function seedPendingCheckout() {
    const email = `e2e+stripe-webhook-${Date.now()}@example.com`;
    const signupRes = await signupVerified(app, { payload: { email, password: 'StrongPassw0rd!' } });
    expect(signupRes.statusCode).toBe(201);
    const { user: { id: userId }, token: { accessToken } } = signupRes.json();
    const becomeRes = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: { authorization: `Bearer ${accessToken}` } });
    expect(becomeRes.statusCode).toBe(200);
    const { id: trainerId } = await prisma.trainer.findUnique({ where: { userId }, select: { id: true } });
    const ids = stripeIdsOf(trainerId.slice(0, 8));
    const now = new Date(Math.floor(Date.now() / 1000) * 1000);
    const periodEnd = new Date(now.getTime() + PERIOD_DAYS * DAY_MS);
    const subscriptionData = {
      tier: FREE,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      stripeCustomerId: ids.customerId,
      stripeCheckoutSessionId: ids.checkoutSessionId,
      checkoutPendingSince: now,
      billingCycle: MONTHLY,
      priceAmount: amountOf(PRO, MONTHLY),
    };
    await prisma.platformSubscription.upsert({ where: { trainerId }, create: { trainerId, ...subscriptionData }, update: subscriptionData });
    stripe.state.subscriptions.set(
      ids.stripeSubscriptionId,
      stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, periodStart: now, periodEnd, trainerId }),
    );
    const invoice = stripeInvoice({
      id: ids.firstInvoiceId,
      subscription: ids.stripeSubscriptionId,
      customer: ids.customerId,
      tier: PRO,
      amount: Math.round(amountOf(PRO, MONTHLY) * 100),
      billingReason: STRIPE_BILLING_REASONS.CREATE,
      paymentIntent: ids.firstPaymentIntentId,
      periodStart: now,
      periodEnd,
      paidAt: now,
      trainerId,
    });
    stripe.state.invoices.set(ids.firstInvoiceId, invoice);
    const session = stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId, invoice: ids.firstInvoiceId });
    return { trainerId, ids, invoice, session, periodStart: now, periodEnd };
  }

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

  it('should make the plan PRO and record the card payment from signed checkout.session.completed and invoice.paid events', async () => {
    const pending = await seedPendingCheckout();

    const responses = [
      await post(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, pending.session)),
      await post(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, pending.invoice)),
    ];

    expect(responses.map((res) => res.statusCode)).toEqual([200, 200]);
    const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId: pending.trainerId } });
    expect(subscription).toMatchObject({
      tier: PRO,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      billingCycle: MONTHLY,
      checkoutPendingSince: null,
      stripeSubscriptionId: pending.ids.stripeSubscriptionId,
      currentPeriodStart: pending.periodStart,
      currentPeriodEnd: pending.periodEnd,
    });
    expect(Number(subscription.priceAmount)).toBe(amountOf(PRO, MONTHLY));
    const payments = await prisma.platformSubscriptionPayment.findMany({ where: { subscriptionId: subscription.id } });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      stripeInvoiceId: pending.ids.firstInvoiceId,
      stripePaymentIntentId: pending.ids.firstPaymentIntentId,
      asaasPaymentId: null,
      billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      invoiceUrl: hostedInvoiceUrlOf(pending.ids.firstInvoiceId),
    });
    expect(Number(payments[0].amount)).toBe(amountOf(PRO, MONTHLY));
  });

  it.each([
    ['one after the other', async (events) => [await post(events[0]), await post(events[1])]],
    ['at the same time', (events) => Promise.all(events.map((event) => post(event)))],
  ])('should link the plan and record one payment when invoice.paid and checkout.session.completed arrive in this order, %s', async (_how, deliver) => {
    const pending = await seedPendingCheckout();
    const events = [stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, pending.invoice), stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, pending.session)];

    const responses = await deliver(events);

    expect(responses.map((res) => res.statusCode)).toEqual([200, 200]);
    const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId: pending.trainerId } });
    expect(subscription).toMatchObject({ tier: PRO, checkoutPendingSince: null, stripeSubscriptionId: pending.ids.stripeSubscriptionId });
    const payments = await prisma.platformSubscriptionPayment.findMany({ where: { subscriptionId: subscription.id } });
    expect(payments.map((payment) => payment.status)).toEqual([ASAAS_PAYMENT_STATUSES.CONFIRMED]);
    expect(await prisma.stripeWebhookEvent.count()).toBe(events.length);
  });

  it('should store each processed event once in stripe_webhook_events and ignore redeliveries', async () => {
    const pending = await seedPendingCheckout();
    const events = [stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, pending.session), stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, pending.invoice)];
    for (const event of events) await post(event);

    const replays = [];
    for (const event of events) replays.push(await post(event));

    expect(replays.map((res) => res.statusCode)).toEqual([200, 200]);
    expect(await prisma.stripeWebhookEvent.count()).toBe(events.length);
    expect(await prisma.platformSubscriptionPayment.count()).toBe(1);
  });

  it('should answer 400 and change nothing for an event signed with another secret', async () => {
    const pending = await seedPendingCheckout();

    const res = await post(stripeEvent(STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED, pending.session), { secret: WRONG_SECRET });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(expect.objectContaining({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) }));
    expect(await prisma.platformSubscription.findUnique({ where: { trainerId: pending.trainerId } })).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    expect(await prisma.stripeWebhookEvent.count()).toBe(0);
  });

  it('should answer 200 to a signed event type it does not handle', async () => {
    const res = await post(stripeEvent('customer.created', { id: 'cus_unhandled', object: 'customer' }));

    expect(res.statusCode).toBe(200);
  });
});
