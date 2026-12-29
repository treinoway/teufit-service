import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  createStripeFake,
  defaultCardOf,
  restoreStripeConfig,
  seedInvoiceCards,
  seedStripePaidTrainer,
  signedWebhook,
  stripeApiError,
  stripeEvent,
  stripeInvoice,
  stripePaymentMethod,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const INVOICE_ID = 'in_paid_with_other_card';
const PAYMENT_INTENT_ID = 'pi_paid_with_other_card';
const DECLINED_CARD_ID = 'pm_declined';
const PAYING_CARD_ID = 'pm_paying';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'stripeWebhookEvent'];

describe('POST /webhooks/stripe: the card that paid an invoice becomes the default', () => {
  let app;
  let stripe;
  let world;
  let paid;

  const post = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const invoicePaidEvent = (billingReason = STRIPE_BILLING_REASONS.UPDATE) => {
    const invoice = stripeInvoice({
      id: INVOICE_ID,
      subscription: paid.stripeSubscriptionId,
      customer: paid.customerId,
      tier: DIAMOND,
      amount: 6000,
      billingReason,
      paymentIntent: PAYMENT_INTENT_ID,
      periodStart: NOW,
      periodEnd: PERIOD_END,
      paidAt: NOW,
    });
    stripe.state.invoices.set(INVOICE_ID, invoice);
    return stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice);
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
    useIncludablePayments(stripe);
    enableBilling({ betaEndDate: BETA_END_DATE });
    paid = seedStripePaidTrainer(world, stripe, {
      tier: PRO,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: INVOICE_ID },
    });
    stripe.state.subscriptions.set(
      paid.stripeSubscriptionId,
      stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: DIAMOND, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
    );
    seedInvoiceCards(stripe, {
      customerId: paid.customerId,
      paymentIntentId: PAYMENT_INTENT_ID,
      payingCard: stripePaymentMethod({ id: PAYING_CARD_ID, customer: paid.customerId, created: NOW }),
      defaultCard: stripePaymentMethod({ id: DECLINED_CARD_ID, customer: paid.customerId, created: PERIOD_START }),
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  it.each(Object.values(STRIPE_BILLING_REASONS))('should replace the declined default card after a paid %s invoice', async (billingReason) => {
    const res = await post(invoicePaidEvent(billingReason));

    expect(res.statusCode).toBe(200);
    expect(defaultCardOf(stripe, paid.customerId)).toBe(PAYING_CARD_ID);
  });

  it('should answer 200 with the payment and the tier applied when Stripe refuses the new default card', async () => {
    stripe.customers.update.mockRejectedValue(stripeApiError());

    const res = await post(invoicePaidEvent());

    expect(res.statusCode).toBe(200);
    expect(stripe.customers.update).toHaveBeenCalledOnce();
    expect(world.row('platformSubscription', { trainerId: paid.trainerId }).tier).toBe(DIAMOND);
    expect(world.row('platformSubscriptionPayment', { stripeInvoiceId: INVOICE_ID }).status).toBe(ASAAS_PAYMENT_STATUSES.CONFIRMED);
  });

  it('should not touch the default card again when the same event is delivered twice', async () => {
    const event = invoicePaidEvent();
    await post(event);
    stripe.state.customers.get(paid.customerId).invoice_settings.default_payment_method = DECLINED_CARD_ID;

    const res = await post(event);

    expect(res.statusCode).toBe(200);
    expect(stripe.customers.update).toHaveBeenCalledOnce();
    expect(defaultCardOf(stripe, paid.customerId)).toBe(DECLINED_CARD_ID);
  });

  it('should make no card call when the transaction fails', async () => {
    vi.spyOn(world.prisma.stripeWebhookEvent, 'create').mockRejectedValueOnce(new Error('database unavailable'));

    const res = await post(invoicePaidEvent());

    expect(res.statusCode).toBe(500);
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(stripe.customers.update).not.toHaveBeenCalled();
  });

  it('should make no card call for a paid invoice no plan row holds', async () => {
    await world.prisma.platformSubscription.deleteMany();

    const res = await post(invoicePaidEvent());

    expect(res.statusCode).toBe(200);
    expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
  });
});
