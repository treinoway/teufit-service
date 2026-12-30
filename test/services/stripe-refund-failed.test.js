import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@sentry/node', async (importOriginal) => ({ ...(await importOriginal()), captureMessage: vi.fn() }));

import * as Sentry from '@sentry/node';
import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  createStripeFake,
  seedStripePaidTrainer,
  stripeApiError,
  stripeCharge,
  stripeEvent,
  stripeRefund,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, OVERDUE, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REFUND_FAILED_LOG_EVENT = 'platform_billing.refund_failed';
const SUCCEEDED = 'succeeded';
const PENDING = 'pending';
const FAILED = 'failed';
const CANCELED = 'canceled';
const FAILURE_REASON = 'expired_or_canceled_card';
const REFUND_ID = 're_returned';
const REFUND_LIST_LIMIT = 100;
const PARTIAL_AMOUNT = 1000;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 5 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 25 * DAY_MS);

describe('handleStripeEvent refund.failed', () => {
  let world;
  let stripe;
  let logger;
  let paid;
  let chargeAmount;

  const handle = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler: createBillingEmailHandler(), logger });
  const paymentRow = () => world.row('platformSubscriptionPayment', { id: 'payment-a-first' });
  const recordedIds = () => world.rows('stripeWebhookEvent').map(({ id }) => id);

  const holdRefund = (spec = {}) => {
    const refund = stripeRefund({ id: REFUND_ID, charge: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount: chargeAmount, status: FAILED, failureReason: FAILURE_REASON, ...spec });
    stripe.state.refunds.set(refund.id, refund);
    return refund;
  };

  const seedPaid = (status) => {
    const lostPlan = status === REFUNDED ? { tier: FREE, stripeSubscriptionId: null } : {};
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, payment: { status }, subscription: lostPlan });
    chargeAmount = stripe.state.charges.get(paid.firstChargeId).amount;
  };

  const expectNoAlert = () => {
    expect(logger.error).not.toHaveBeenCalled();
    expect(Sentry.captureMessage).not.toHaveBeenCalled();
  };

  const expectOneAlert = (event, overrides = {}) => {
    const context = {
      event: REFUND_FAILED_LOG_EVENT,
      stripeEventId: event.id,
      refundId: REFUND_ID,
      chargeId: paid.firstChargeId,
      paymentIntentId: paid.firstPaymentIntentId,
      paymentId: 'payment-a-first',
      failureReason: FAILURE_REASON,
      ...overrides,
    };
    expect(logger.error.mock.calls).toEqual([[context, expect.any(String)]]);
    expect(Sentry.captureMessage.mock.calls).toEqual([[expect.any(String), { level: 'error', tags: { event: REFUND_FAILED_LOG_EVENT }, extra: context }]]);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    stripe = createStripeFake();
    logger = createLogger();
    enableBilling();
    seedPaid(REFUNDED);
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  it('should mark the payment CONFIRMED, record the event and alert once, from what Stripe holds and not the payload', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, { ...holdRefund(), status: PENDING, charge: 'ch_stale', failure_reason: 'stale' });

    await handle(event);

    expect(paymentRow().status).toBe(CONFIRMED);
    expect(recordedIds()).toEqual([event.id]);
    expect(stripe.refunds.list).toHaveBeenCalledWith({ charge: paid.firstChargeId, limit: REFUND_LIST_LIMIT });
    expectOneAlert(event);
  });

  it('should not give the plan back nor write to Stripe when a refund canceled in the Dashboard leaves only a partial one', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund({ status: CANCELED, failureReason: null }));
    holdRefund({ id: 're_partial', amount: PARTIAL_AMOUNT, status: SUCCEEDED, failureReason: null });
    const subscriptionBefore = structuredClone(world.row('platformSubscription', { trainerId: paid.trainerId }));

    await handle(event);

    expect(paymentRow().status).toBe(CONFIRMED);
    expect(world.row('platformSubscription', { trainerId: paid.trainerId })).toEqual(subscriptionBefore);
    for (const write of [stripe.subscriptions.update, stripe.subscriptions.cancel, stripe.refunds.create]) expect(write).not.toHaveBeenCalled();
    expectOneAlert(event, { failureReason: null });
  });

  it('should only record the event when Stripe no longer holds the refund as failed', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, { ...holdRefund({ status: SUCCEEDED, failureReason: null }), status: FAILED });

    await handle(event);

    expect(recordedIds()).toEqual([event.id]);
    expect(paymentRow().status).toBe(REFUNDED);
    expectNoAlert();
  });

  it('should only record the event when the other refunds still add up to the whole charge', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund());
    holdRefund({ id: 're_second', amount: PARTIAL_AMOUNT, status: SUCCEEDED, failureReason: null });
    holdRefund({ id: 're_third', amount: chargeAmount - PARTIAL_AMOUNT, status: PENDING, failureReason: null });

    await handle(event);

    expect(recordedIds()).toEqual([event.id]);
    expect(paymentRow().status).toBe(REFUNDED);
    expectNoAlert();
  });

  it('should alert with a null paymentId and record the event when no payment row matches', async () => {
    await world.prisma.platformSubscriptionPayment.deleteMany();
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund());

    await handle(event);

    expect(recordedIds()).toEqual([event.id]);
    expectOneAlert(event, { paymentId: null });
  });

  it('should change nothing and alert no more when the same event is delivered again', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund());

    await handle(event);
    const paymentAfterFirst = structuredClone(paymentRow());
    const second = await handle(event);

    expect(second).toEqual({ handled: false });
    expect(paymentRow()).toEqual(paymentAfterFirst);
    expectOneAlert(event);
  });

  it.each([
    ['the refund', () => stripe.refunds.retrieve],
    ['the charge', () => stripe.charges.retrieve],
    ['the refunds of the charge', () => stripe.refunds.list],
  ])('should throw with nothing recorded and no alert when Stripe cannot read %s', async (_label, readOf) => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund());
    readOf().mockRejectedValue(stripeApiError());

    await expect(handle(event)).rejects.toMatchObject({ httpStatus: 502 });

    expect(recordedIds()).toEqual([]);
    expect(paymentRow().status).toBe(REFUNDED);
    expectNoAlert();
  });

  it('should leave the payment as it is and not alert when the transaction fails', async () => {
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund());
    const failure = new Error('transaction failed');
    world.prisma.$transaction = vi.fn().mockRejectedValue(failure);

    await expect(handle(event)).rejects.toBe(failure);

    expect(paymentRow().status).toBe(REFUNDED);
    expectNoAlert();
  });

  it.each([CONFIRMED, OVERDUE])('should alert and leave a payment that is %s untouched', async (status) => {
    world = createBillingWorld();
    seedPaid(status);
    const paymentBefore = structuredClone(paymentRow());
    const event = stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund({ amount: PARTIAL_AMOUNT }));

    await handle(event);

    expect(paymentRow()).toEqual(paymentBefore);
    expectOneAlert(event);
  });

  it('should mark the payment REFUNDED again when a new full refund succeeds later', async () => {
    await handle(stripeEvent(STRIPE_EVENT_TYPES.REFUND_FAILED, holdRefund()));
    const statusAfterFailure = paymentRow().status;
    const charge = stripeCharge({ id: paid.firstChargeId, paymentIntent: paid.firstPaymentIntentId, amount: chargeAmount, amountRefunded: chargeAmount, refunded: true });
    stripe.state.charges.set(charge.id, charge);

    await handle(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, charge));

    expect([statusAfterFailure, paymentRow().status]).toEqual([CONFIRMED, REFUNDED]);
  });
});
