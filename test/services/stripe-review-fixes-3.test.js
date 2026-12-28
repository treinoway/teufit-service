import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-tier-change-service.js';
import { cancelPlan } from '../../src/services/platform-subscription-service.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS, STRIPE_EVENT_TYPES } from '../../src/constants/stripe-billing.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, DAY_MS, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  PRORATION,
  STRIPE_BILLING_REASONS,
  createStripeFake,
  priceIdOf,
  seedStripePaidTrainer,
  stripeApiError,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { MONTHLY } = ASAAS_CYCLES;
const { CONFIRMED } = ASAAS_PAYMENT_STATUSES;
const { ORPHAN_PAYMENT } = PLATFORM_BILLING_LOG_EVENTS;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const RECENT_PAYMENT = new Date(NOW.getTime() - DAY_MS);
const RECENT_PERIOD_END = new Date(RECENT_PAYMENT.getTime() + 31 * DAY_MS);
const UPGRADE_INVOICE_ID = 'in_upgrade_c';
const RACING_UPGRADE_INVOICE_ID = 'in_racing_upgrade_c';
const PRORATION_CENTS = 4667;
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000 });
const OPEN_STATUS = 'open';
const VOID_STATUS = 'void';
const PLAN_CHANGED_CONFLICT = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
});
const STRIPE_API_FAILURE = Object.freeze({
  httpStatus: STRIPE_ERRORS.API_FAILED.status,
  error: STRIPE_ERRORS.API_FAILED.code,
  messageCode: STRIPE_ERRORS.API_FAILED.messageCode,
});
const REFUND_FAILURE = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.REFUND_FAILED.status,
  error: PLATFORM_PLAN_ERRORS.REFUND_FAILED.code,
  messageCode: PLATFORM_PLAN_ERRORS.REFUND_FAILED.messageCode,
});
const UNDONE_UPGRADE_RESULT = Object.freeze({ tier: PRO, pendingTier: null });
const NO_PENDING_ROW = Object.freeze({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });

// Builds the open proration invoice of an upgrade of the trainer to DIAMOND.
function openUpgradeInvoiceOf(paid) {
  return stripeInvoice({
    id: UPGRADE_INVOICE_ID,
    subscription: paid.stripeSubscriptionId,
    customer: paid.customerId,
    tier: DIAMOND,
    amount: PRORATION_CENTS,
    status: OPEN_STATUS,
    billingReason: STRIPE_BILLING_REASONS.UPDATE,
    periodStart: NOW,
    periodEnd: PERIOD_END,
  });
}

// Makes the Stripe subscription of the trainer bill `tier`, with extra fields (pending_update, latest_invoice).
function holdTierAtStripe(stripe, paid, tier, { periodStart = PERIOD_START, periodEnd = PERIOD_END, ...extra } = {}) {
  const subscription = stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier, periodStart, periodEnd, trainerId: paid.trainerId });
  stripe.state.subscriptions.set(paid.stripeSubscriptionId, { ...subscription, ...extra });
}

// Seeds the open proration invoice of a pending DIAMOND upgrade, with the subscription still on PRO and its pending update.
function seedOpenUpgradeInvoice(stripe, paid, period = {}) {
  stripe.state.invoices.set(UPGRADE_INVOICE_ID, openUpgradeInvoiceOf(paid));
  holdTierAtStripe(stripe, paid, PRO, { ...period, pending_update: PENDING_UPDATE, latest_invoice: UPGRADE_INVOICE_ID });
}

// Wraps invoices.voidInvoice so `afterFirstVoid` runs once, right after the first successful void (later voids only void).
function runAfterFirstVoid(stripe, afterFirstVoid) {
  const baseVoid = stripe.invoices.voidInvoice.getMockImplementation();
  let ran = false;
  stripe.invoices.voidInvoice.mockImplementation(async (invoiceId) => {
    const voided = await baseVoid(invoiceId);
    if (!ran) {
      ran = true;
      await afterFirstVoid();
    }
    return voided;
  });
}

// Wraps subscriptions.update so `afterStripe` runs once Stripe accepted the update, before the request writes its answer.
function runAfterStripeUpdate(stripe, afterStripe) {
  const baseUpdate = stripe.subscriptions.update.getMockImplementation();
  stripe.subscriptions.update.mockImplementation(async (...args) => {
    const result = await baseUpdate(...args);
    await afterStripe(...args);
    return result;
  });
}

// Invoice ids the fake was asked to void, in call order.
function voidedInvoiceIds(stripe) {
  return stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId);
}

// Subscription updates that asked Stripe to cancel at the end of the period.
function cancelAtPeriodEndUpdates(stripe) {
  return stripe.subscriptions.update.mock.calls.filter(([, params]) => params && 'cancel_at_period_end' in params);
}

// Orphan-payment log contexts the logger received.
function orphanLogs(logger) {
  return logger.error.mock.calls.map(([context]) => context).filter((context) => context?.event === ORPHAN_PAYMENT);
}

// Builds the error Stripe answers when an invoice that is no longer open is voided.
function voidRefusedError() {
  return new Stripe.errors.StripeInvalidRequestError({ message: 'You can only void open invoices.', type: 'invalid_request_error' });
}

describe('Stripe billing review fixes, third round (F1-F4, F8) of platform-tier-change-service and platform-subscription-service', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;

  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const paymentsOf = (stripeInvoiceId) => world.rows('platformSubscriptionPayment', { stripeInvoiceId });
  const seedPaid = (spec = {}) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
  const changeTo = (trainerId, tier) => changeBillingTier(world.prisma, stripe, trainerId, tier, logger);
  const cancel = (trainerId) => cancelPlan(world.prisma, stripe, trainerId, logger);
  const handle = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler, logger });
  const moveRow = (trainerId, data) => world.prisma.platformSubscription.updateMany({ where: { trainerId }, data });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    stripe = useIncludablePayments(createStripeFake());
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('F1: undo of a pending upgrade whose row a webhook cleared between the void and the row write', () => {
    let paid;

    const dropPendingUpdateAtStripe = () => holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
    const deliverSubscriptionEvent = (type) => handle(stripeEvent(type, stripe.state.subscriptions.get(paid.stripeSubscriptionId)));

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      seedOpenUpgradeInvoice(stripe, paid);
    });

    describe.each([
      ['customer.subscription.updated without the pending update', STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED],
      ['customer.subscription.pending_update_expired', STRIPE_EVENT_TYPES.SUBSCRIPTION_PENDING_UPDATE_EXPIRED],
    ])('when the real webhook for %s commits first', (_label, eventType) => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, async () => {
          dropPendingUpdateAtStripe();
          await deliverSubscriptionEvent(eventType);
        });
      });

      it('should answer the current tier with nothing pending instead of a 409', async () => {
        const outcome = await changeTo(paid.trainerId, PRO).catch((error) => error);

        expect(outcome).toEqual(UNDONE_UPGRADE_RESULT);
      });

      it('should leave the row on the current tier with no pending change and the invoice void', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject(NO_PENDING_ROW);
        expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
      });

      it('should not update the Stripe subscription', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe('when the pending change was cleared from the row by another writer', () => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, () => moveRow(paid.trainerId, { pendingTier: null, stripePendingInvoiceId: null }));
      });

      it('should answer the current tier with nothing pending instead of a 409', async () => {
        const outcome = await changeTo(paid.trainerId, PRO).catch((error) => error);

        expect(outcome).toEqual(UNDONE_UPGRADE_RESULT);
      });
    });

    describe('when the row moved to another tier meanwhile', () => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, () => moveRow(paid.trainerId, { tier: STARTER, pendingTier: null, stripePendingInvoiceId: null }));
      });

      it('should still reject with the 409 plan-changed conflict', async () => {
        await expect(changeTo(paid.trainerId, PRO)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should not write over the tier the row moved to', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: STARTER, pendingTier: null });
      });
    });

    describe('when the row moved to another pending change meanwhile', () => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, () => moveRow(paid.trainerId, { pendingTier: STARTER, stripePendingInvoiceId: null }));
      });

      it('should still reject with the 409 plan-changed conflict', async () => {
        await expect(changeTo(paid.trainerId, PRO)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });
    });
  });

  describe('F2: undo while an upgrade claim is still settling (pendingTier higher, no invoice yet)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: null } });
      holdTierAtStripe(stripe, paid, PRO);
    });

    it('should reject with the 409 plan-changed conflict', async () => {
      await expect(changeTo(paid.trainerId, PRO)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
    });

    it('should not switch the Stripe price nor void anything', async () => {
      await changeTo(paid.trainerId, PRO).catch(() => null);

      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
    });

    it('should leave the claim of the upgrade on the row', async () => {
      await changeTo(paid.trainerId, PRO).catch(() => null);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: null });
    });

    describe('undo of a pending downgrade (pendingTier lower, no invoice)', () => {
      let diamond;

      beforeEach(() => {
        diamond = seedPaid({ key: 'd', tier: DIAMOND, subscription: { pendingTier: STARTER } });
      });

      it('should still switch the Stripe price back to the current tier without proration', async () => {
        await expect(changeTo(diamond.trainerId, DIAMOND)).resolves.toEqual({ tier: DIAMOND, pendingTier: null });

        expect(stripe.subscriptions.update).toHaveBeenCalledOnce();
        expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
          items: [expect.objectContaining({ price: priceIdOf(DIAMOND, MONTHLY) })],
          proration_behavior: PRORATION.NONE,
        });
      });
    });
  });

  describe('F3: upgrade left pending by Stripe while the row changed meanwhile', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid();
      seedOpenUpgradeInvoice(stripe, paid);
      runAfterStripeUpdate(stripe, () => moveRow(paid.trainerId, { tier: STARTER, pendingTier: null }));
    });

    it('should void the open proration invoice so it can no longer be paid', async () => {
      await changeTo(paid.trainerId, DIAMOND).catch(() => null);

      expect(voidedInvoiceIds(stripe)).toEqual([UPGRADE_INVOICE_ID]);
      expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
    });

    it('should void the invoice before logging the orphan payment and answering 409', async () => {
      const orphanLogsAtVoid = [];
      const baseVoid = stripe.invoices.voidInvoice.getMockImplementation();
      stripe.invoices.voidInvoice.mockImplementation(async (invoiceId) => {
        orphanLogsAtVoid.push(orphanLogs(logger).length);
        return baseVoid(invoiceId);
      });

      await expect(changeTo(paid.trainerId, DIAMOND)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);

      expect(orphanLogsAtVoid).toEqual([0]);
      expect(orphanLogs(logger)).toEqual([expect.objectContaining({ trainerId: paid.trainerId, tier: DIAMOND })]);
    });

    it('should still answer the 409 and log the orphan payment when the void fails', async () => {
      stripe.invoices.voidInvoice.mockRejectedValueOnce(stripeApiError());

      await expect(changeTo(paid.trainerId, DIAMOND)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);

      expect(voidedInvoiceIds(stripe)).toEqual([UPGRADE_INVOICE_ID]);
      expect(orphanLogs(logger)).toHaveLength(1);
    });
  });

  describe('F4: cancel while an upgrade claim is in flight', () => {
    describe('when the row read carries the claim (pendingTier higher, no invoice yet)', () => {
      describe.each([
        ['outside the guarantee (scheduled cancellation)', 'o', { periodStart: PERIOD_START, periodEnd: PERIOD_END }],
        ['inside the 7-day guarantee (refund)', 'g', { periodStart: RECENT_PAYMENT, periodEnd: RECENT_PERIOD_END, paidAt: RECENT_PAYMENT }],
      ])('%s', (_label, key, period) => {
        let paid;

        beforeEach(() => {
          paid = seedPaid({ key, ...period, subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: null } });
          holdTierAtStripe(stripe, paid, PRO, { periodStart: period.periodStart, periodEnd: period.periodEnd });
        });

        it('should reject with the 409 plan-changed conflict', async () => {
          await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
        });

        it('should neither schedule the cancellation at Stripe nor request a refund', async () => {
          await cancel(paid.trainerId).catch(() => null);

          expect(cancelAtPeriodEndUpdates(stripe)).toEqual([]);
          expect(stripe.refunds.create).not.toHaveBeenCalled();
        });

        it('should leave the row and its first payment untouched', async () => {
          await cancel(paid.trainerId).catch(() => null);

          expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: false, pendingTier: DIAMOND, stripePendingInvoiceId: null });
          expect(paymentsOf(paid.firstInvoiceId)[0].status).toBe(CONFIRMED);
        });
      });
    });

    describe.each([
      ['an upgrade claim stored its invoice', { pendingTier: DIAMOND, stripePendingInvoiceId: RACING_UPGRADE_INVOICE_ID }],
      ['only the pending invoice id changed', { stripePendingInvoiceId: RACING_UPGRADE_INVOICE_ID }],
    ])('when %s while Stripe scheduled the cancellation', (_label, racingData) => {
      let paid;

      beforeEach(() => {
        paid = seedPaid();
        holdTierAtStripe(stripe, paid, PRO);
        runAfterStripeUpdate(stripe, async (_id, params) => {
          if (params && 'cancel_at_period_end' in params) await moveRow(paid.trainerId, racingData);
        });
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should not mark the row cancelled at the end of the period', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ cancelAtPeriodEnd: false, stripePendingInvoiceId: RACING_UPGRADE_INVOICE_ID });
      });
    });
  });

  describe('F8: Stripe failures around the void of a pending upgrade invoice', () => {
    describe('undo when the void is refused and reading the invoice fails', () => {
      let paid;

      beforeEach(() => {
        paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
        seedOpenUpgradeInvoice(stripe, paid);
        stripe.invoices.voidInvoice.mockRejectedValueOnce(voidRefusedError());
        stripe.invoices.retrieve.mockRejectedValueOnce(stripeApiError());
      });

      it('should reject with the 502 Stripe failure', async () => {
        await expect(changeTo(paid.trainerId, PRO)).rejects.toMatchObject(STRIPE_API_FAILURE);
      });

      it('should leave the row untouched and not update the Stripe subscription', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe('guarantee cancel when the void succeeds and the refund fails', () => {
      let paid;
      const guaranteePeriod = { periodStart: RECENT_PAYMENT, periodEnd: RECENT_PERIOD_END };

      beforeEach(() => {
        paid = seedPaid({ key: 'g', ...guaranteePeriod, paidAt: RECENT_PAYMENT, subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
        seedOpenUpgradeInvoice(stripe, paid, guaranteePeriod);
        stripe.refunds.create.mockRejectedValueOnce(stripeApiError());
      });

      it('should reject with the 502 refund failure', async () => {
        await expect(cancel(paid.trainerId)).rejects.toMatchObject(REFUND_FAILURE);
      });

      it('should leave the upgrade invoice void and the first payment CONFIRMED', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
        expect(paymentsOf(paid.firstInvoiceId)[0].status).toBe(CONFIRMED);
      });

      it('should keep the paid plan instead of moving it to FREE', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId).tier).toBe(PRO);
        expect(storedRow(paid.trainerId).tier).not.toBe(FREE);
      });
    });
  });
});
