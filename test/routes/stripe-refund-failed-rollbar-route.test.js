import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves and the fake Rollbar client the mocked src/rollbar.js exports.
const hoisted = vi.hoisted(() => ({ world: null, rollbar: { error: vi.fn() } }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});
vi.mock('../../src/rollbar.js', () => ({ rollbar: hoisted.rollbar }));

import { setupApp } from '../helpers/setup-app.js';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { STRIPE_REFUND_STATUSES } from '../../src/constants/stripe-billing.js';
import { DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  createStripeFake,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeEvent,
  stripeRefund,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { FAILED, SUCCEEDED } = STRIPE_REFUND_STATUSES;
const REFUND_FAILED_LOG_EVENT = PLATFORM_BILLING_LOG_EVENTS.REFUND_FAILED;
const REFUND_ID = 're_returned';
const FAILURE_REASON = 'expired_or_canceled_card';
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 5 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 25 * DAY_MS);
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'stripeWebhookEvent'];

describe('POST /webhooks/stripe refund.failed alert in Rollbar', () => {
  let app;
  let stripe;
  let world;
  let paid;
  let logLines;

  const post = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const alertLogs = () => logLines.map((line) => JSON.parse(line)).filter(({ event }) => event === REFUND_FAILED_LOG_EVENT);
  const holdRefund = (spec) => {
    const { amount } = stripe.state.charges.get(paid.firstChargeId);
    const refund = stripeRefund({ id: REFUND_ID, charge: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount, ...spec });
    stripe.state.refunds.set(refund.id, refund);
    return refund;
  };

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: { level: 'error', stream: { write: (line) => logLines.push(line) } }, stripe });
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
    logLines = [];
    for (const model of MODELS) await world.prisma[model].deleteMany();
    stripe.reset();
    enableBilling();
    paid = seedStripePaidTrainer(world, stripe, {
      tier: PRO,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      payment: { status: ASAAS_PAYMENT_STATUSES.REFUNDED },
      subscription: { tier: FREE, stripeSubscriptionId: null },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  it('should send one Rollbar error with the logged message and context, and a fingerprint per refund', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund({ status: FAILED, failureReason: FAILURE_REASON }));

    const res = await post(event);

    expect(res.statusCode).toBe(200);
    expect(alertLogs()).toHaveLength(1);
    expect(hoisted.rollbar.error.mock.calls).toEqual([
      [
        alertLogs()[0].msg,
        {
          event: REFUND_FAILED_LOG_EVENT,
          stripeEventId: event.id,
          refundId: REFUND_ID,
          chargeId: paid.firstChargeId,
          paymentIntentId: paid.firstPaymentIntentId,
          paymentId: 'payment-a-first',
          failureReason: FAILURE_REASON,
          fingerprint: `${REFUND_FAILED_LOG_EVENT}:${REFUND_ID}`,
        },
      ],
    ]);
  });

  it('should send nothing to Rollbar when Stripe no longer holds the refund as failed', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, { ...holdRefund({ status: SUCCEEDED }), status: FAILED });

    const res = await post(event);

    expect(res.statusCode).toBe(200);
    expect(world.rows('stripeWebhookEvent').map(({ id }) => id)).toEqual([event.id]);
    expect(hoisted.rollbar.error).not.toHaveBeenCalled();
  });
});
