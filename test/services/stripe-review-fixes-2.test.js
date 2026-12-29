import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Stripe from 'stripe';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-tier-change-service.js';
import { cancelPlan } from '../../src/services/platform-subscription-service.js';
import { invoicePaymentIntentId } from '../../src/billing/stripe-objects.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS } from '../../src/constants/stripe-billing.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, DAY_MS, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  PRORATION,
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  amountOf,
  createStripeFake,
  priceIdOf,
  seedStripePaidTrainer,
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
const UPGRADE_INVOICE_ID = 'in_upgrade_b';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_upgrade_b';
const OTHER_UPGRADE_INVOICE_ID = 'in_some_other_upgrade';
const PRORATION_CENTS = 4667;
const PRORATION_AMOUNT = PRORATION_CENTS / 100;
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000 });
const OPEN_STATUS = 'open';
const PAID_STATUS = 'paid';
const VOID_STATUS = 'void';
const CANCELED_STATUS = 'canceled';
const PAYMENT_INTENT_TYPE = 'payment_intent';
const OLD_INTENT_ID = 'pi_old';
const NEW_INTENT_ID = 'pi_new';
const SCHEDULED_RESULT = Object.freeze({ cancelAtPeriodEnd: true, refunded: false });
const REFUNDED_RESULT = Object.freeze({ cancelAtPeriodEnd: false, refunded: true });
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
const STRIPE_OUTAGES = [
  ['a Stripe API error', () => new Stripe.errors.StripeAPIError({ message: 'Stripe is down', type: 'api_error' })],
  ['a network error', () => new Stripe.errors.StripeConnectionError({ message: 'socket hang up', type: 'api_connection_error' })],
];

// Builds the proration invoice of an upgrade of the trainer to DIAMOND, paid (with its payment intent) or still open.
function upgradeInvoiceOf(paid, status) {
  return stripeInvoice({
    id: UPGRADE_INVOICE_ID,
    subscription: paid.stripeSubscriptionId,
    customer: paid.customerId,
    tier: DIAMOND,
    amount: PRORATION_CENTS,
    status,
    billingReason: STRIPE_BILLING_REASONS.UPDATE,
    paymentIntent: status === PAID_STATUS ? UPGRADE_PAYMENT_INTENT_ID : null,
    periodStart: NOW,
    periodEnd: PERIOD_END,
    paidAt: status === PAID_STATUS ? NOW : null,
  });
}

// Makes the Stripe subscription of the trainer bill `tier`, with extra fields (pending_update, latest_invoice).
function holdTierAtStripe(stripe, paid, tier, { periodStart = PERIOD_START, periodEnd = PERIOD_END, ...extra } = {}) {
  const subscription = stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier, periodStart, periodEnd, trainerId: paid.trainerId });
  stripe.state.subscriptions.set(paid.stripeSubscriptionId, { ...subscription, ...extra });
}

// Seeds the unpaid (open) or already paid proration invoice of a pending DIAMOND upgrade; a paid one is already applied at Stripe.
function seedPendingUpgradeInvoice(stripe, paid, status, period = {}) {
  stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, status));
  if (status === PAID_STATUS) holdTierAtStripe(stripe, paid, DIAMOND, period);
  else holdTierAtStripe(stripe, paid, PRO, { ...period, pending_update: PENDING_UPDATE, latest_invoice: UPGRADE_INVOICE_ID });
}

// Seeds the proration invoice of a pending DIAMOND upgrade that Stripe already voided (e.g. pending_update_expired), the subscription back on PRO.
function seedVoidedUpgradeInvoice(stripe, paid) {
  stripe.state.invoices.set(UPGRADE_INVOICE_ID, { ...upgradeInvoiceOf(paid, OPEN_STATUS), status: VOID_STATUS });
  holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
}

// Wraps invoices.voidInvoice so each call records the row and the Stripe writes that had happened when it was made.
function recordStateAtVoid(stripe, readRow) {
  const seen = [];
  const baseVoid = stripe.invoices.voidInvoice.getMockImplementation();
  stripe.invoices.voidInvoice.mockImplementation(async (invoiceId) => {
    seen.push({ row: { ...readRow() }, updatesBefore: stripe.subscriptions.update.mock.calls.length, refundsBefore: stripe.refunds.create.mock.calls.length });
    return baseVoid(invoiceId);
  });
  return seen;
}

// Wraps subscriptions.update so `afterStripe` runs once Stripe accepted the update, before the request writes its answer.
function runAfterStripeUpdate(stripe, afterStripe) {
  const baseUpdate = stripe.subscriptions.update.getMockImplementation();
  stripe.subscriptions.update.mockImplementation(async (...args) => {
    const result = await baseUpdate(...args);
    await afterStripe();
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

// Builds one InvoicePayment entry of an invoice paid (or tried) by a payment intent.
function invoicePayment(status, paymentIntent) {
  return { object: 'invoice_payment', status, payment: { type: PAYMENT_INTENT_TYPE, payment_intent: paymentIntent } };
}

// Builds an invoice whose payments list holds the given entries.
function invoiceWithPayments(entries) {
  return { id: 'in_many_payments', object: 'invoice', payments: { object: 'list', data: entries } };
}

describe('Stripe billing review fixes, second round (R1, R2, R3, R5)', () => {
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

  describe('R1: undo of a pending upgrade voids its invoice first', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
    });

    describe('when the invoice is still open', () => {
      beforeEach(() => {
        seedPendingUpgradeInvoice(stripe, paid, OPEN_STATUS);
      });

      it('should void the invoice while the row still carries the pending upgrade and before any subscription update', async () => {
        const seen = recordStateAtVoid(stripe, () => storedRow(paid.trainerId));

        await changeTo(paid.trainerId, PRO);

        expect(seen).toHaveLength(1);
        expect(seen[0].row).toMatchObject({ pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
        expect(seen[0].updatesBefore).toBe(0);
      });

      it('should answer the current tier with nothing pending', async () => {
        await expect(changeTo(paid.trainerId, PRO)).resolves.toEqual({ tier: PRO, pendingTier: null });
      });

      it('should clear the pending tier and its invoice and keep the tier', async () => {
        await changeTo(paid.trainerId, PRO);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
        expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
      });

      it('should not update the Stripe subscription, since voiding the invoice already discards the pending update', async () => {
        await changeTo(paid.trainerId, PRO);

        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe('when the invoice was paid meanwhile (void refused)', () => {
      beforeEach(() => {
        seedPendingUpgradeInvoice(stripe, paid, PAID_STATUS);
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(changeTo(paid.trainerId, PRO)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should leave the pending upgrade and its invoice on the row for the webhook to apply', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
      });

      it('should not switch the Stripe subscription back to the old price', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe('when Stripe already voided the invoice (void refused, invoice void)', () => {
      beforeEach(() => {
        seedVoidedUpgradeInvoice(stripe, paid);
      });

      it('should answer the current tier with nothing pending', async () => {
        await expect(changeTo(paid.trainerId, PRO)).resolves.toEqual({ tier: PRO, pendingTier: null });
      });

      it('should clear the pending tier and its invoice from the row', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
      });

      it('should not update the Stripe subscription, whose pending update is already discarded', async () => {
        await changeTo(paid.trainerId, PRO).catch(() => null);

        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe.each(STRIPE_OUTAGES)('when the void fails with %s', (_label, buildError) => {
      beforeEach(() => {
        seedPendingUpgradeInvoice(stripe, paid, OPEN_STATUS);
        stripe.invoices.voidInvoice.mockRejectedValueOnce(buildError());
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

    describe('undo of a pending downgrade (no invoice)', () => {
      let diamond;

      beforeEach(() => {
        diamond = seedPaid({ key: 'd', tier: DIAMOND, subscription: { pendingTier: STARTER } });
      });

      it('should switch the Stripe price back to the current tier without proration', async () => {
        await changeTo(diamond.trainerId, DIAMOND);

        expect(stripe.subscriptions.update).toHaveBeenCalledOnce();
        expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
          items: [expect.objectContaining({ price: priceIdOf(DIAMOND, MONTHLY) })],
          proration_behavior: PRORATION.NONE,
        });
      });

      it('should void nothing', async () => {
        await changeTo(diamond.trainerId, DIAMOND);

        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      });
    });
  });

  describe('R2: upgrade paid in the request whose invoice.paid webhook committed first', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid();
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, PAID_STATUS));
      holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
    });

    describe('when the webhook applied this upgrade', () => {
      beforeEach(() => {
        runAfterStripeUpdate(stripe, () => handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, stripe.state.invoices.get(UPGRADE_INVOICE_ID))));
      });

      it('should answer the new tier with nothing pending and the amount paid', async () => {
        const result = await changeTo(paid.trainerId, DIAMOND);

        expect(result).toMatchObject({ tier: DIAMOND, pendingTier: null, amount: PRORATION_AMOUNT });
        expect(result.checkoutUrl ?? null).toBeNull();
      });

      it('should not log an orphan payment', async () => {
        await changeTo(paid.trainerId, DIAMOND).catch(() => null);

        expect(orphanLogs(logger)).toEqual([]);
      });

      it('should keep the upgrade the webhook applied, with a single payment for its invoice', async () => {
        await changeTo(paid.trainerId, DIAMOND).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, pendingTier: null, priceAmount: amountOf(DIAMOND, MONTHLY), upgradePaymentIds: [UPGRADE_INVOICE_ID] });
        expect(paymentsOf(UPGRADE_INVOICE_ID)).toHaveLength(1);
      });
    });

    describe.each([
      ['the row moved to another tier', { tier: STARTER, pendingTier: null }],
      ['the row holds the new tier but does not remember this invoice', { tier: DIAMOND, pendingTier: null, upgradedFromTier: PRO, upgradePaymentIds: [OTHER_UPGRADE_INVOICE_ID] }],
    ])('when %s', (_label, rowData) => {
      beforeEach(() => {
        runAfterStripeUpdate(stripe, () => world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: rowData }));
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(changeTo(paid.trainerId, DIAMOND)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should log the charge as an orphan payment', async () => {
        await changeTo(paid.trainerId, DIAMOND).catch(() => null);

        expect(orphanLogs(logger)).toEqual([expect.objectContaining({ trainerId: paid.trainerId, tier: DIAMOND })]);
      });
    });
  });

  describe('R3: cancel while an upgrade is pending voids its invoice first', () => {
    describe('scheduled cancellation (outside the guarantee)', () => {
      let paid;

      beforeEach(() => {
        paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      });

      describe('when the invoice is still open', () => {
        beforeEach(() => {
          seedPendingUpgradeInvoice(stripe, paid, OPEN_STATUS);
        });

        it('should void the invoice before asking Stripe to cancel at the end of the period', async () => {
          const seen = recordStateAtVoid(stripe, () => storedRow(paid.trainerId));

          await cancel(paid.trainerId);

          expect(voidedInvoiceIds(stripe)).toEqual([UPGRADE_INVOICE_ID]);
          expect(seen[0].updatesBefore).toBe(0);
          expect(cancelAtPeriodEndUpdates(stripe)).toHaveLength(1);
        });

        it('should schedule the cancellation and leave no pending change on the row', async () => {
          await expect(cancel(paid.trainerId)).resolves.toEqual(SCHEDULED_RESULT);

          expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, pendingTier: null, stripePendingInvoiceId: null });
          expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
        });
      });

      describe('when the invoice was paid meanwhile (void refused)', () => {
        beforeEach(() => {
          seedPendingUpgradeInvoice(stripe, paid, PAID_STATUS);
        });

        it('should reject with the 409 plan-changed conflict', async () => {
          await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
        });

        it('should not schedule the cancellation and leave the row untouched', async () => {
          await cancel(paid.trainerId).catch(() => null);

          expect(cancelAtPeriodEndUpdates(stripe)).toEqual([]);
          expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: false, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
        });
      });

      describe('when Stripe already voided the invoice (void refused, invoice void)', () => {
        beforeEach(() => {
          seedVoidedUpgradeInvoice(stripe, paid);
        });

        it('should still schedule the cancellation at Stripe', async () => {
          await expect(cancel(paid.trainerId)).resolves.toEqual(SCHEDULED_RESULT);

          expect(cancelAtPeriodEndUpdates(stripe)).toHaveLength(1);
        });

        it('should mark the row cancelled at the end of the period and clear the pending change', async () => {
          await cancel(paid.trainerId).catch(() => null);

          expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, pendingTier: null, stripePendingInvoiceId: null });
        });
      });

      describe('when the void fails with a Stripe API error', () => {
        beforeEach(() => {
          seedPendingUpgradeInvoice(stripe, paid, OPEN_STATUS);
          stripe.invoices.voidInvoice.mockRejectedValueOnce(STRIPE_OUTAGES[0][1]());
        });

        it('should reject with the 502 Stripe failure without scheduling the cancellation', async () => {
          await expect(cancel(paid.trainerId)).rejects.toMatchObject(STRIPE_API_FAILURE);

          expect(cancelAtPeriodEndUpdates(stripe)).toEqual([]);
          expect(storedRow(paid.trainerId)).toMatchObject({ cancelAtPeriodEnd: false, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
        });
      });

      it('should void nothing when no upgrade invoice is pending (a pending downgrade)', async () => {
        const diamond = seedPaid({ key: 'd', tier: DIAMOND, subscription: { pendingTier: STARTER } });

        await expect(cancel(diamond.trainerId)).resolves.toEqual(SCHEDULED_RESULT);

        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      });
    });

    describe('refund under the 7-day guarantee', () => {
      let paid;
      const guaranteePeriod = { periodStart: RECENT_PAYMENT, periodEnd: RECENT_PERIOD_END };

      beforeEach(() => {
        paid = seedPaid({ key: 'g', ...guaranteePeriod, paidAt: RECENT_PAYMENT, subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      });

      describe('when the invoice is still open', () => {
        beforeEach(() => {
          seedPendingUpgradeInvoice(stripe, paid, OPEN_STATUS, guaranteePeriod);
        });

        it('should void the invoice before requesting the refund', async () => {
          const seen = recordStateAtVoid(stripe, () => storedRow(paid.trainerId));

          await expect(cancel(paid.trainerId)).resolves.toEqual(REFUNDED_RESULT);

          expect(voidedInvoiceIds(stripe)).toEqual([UPGRADE_INVOICE_ID]);
          expect(seen[0].refundsBefore).toBe(0);
          expect(stripe.refunds.create).toHaveBeenCalledOnce();
        });

        it('should leave no pending change on the refunded row', async () => {
          await cancel(paid.trainerId);

          expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, pendingTier: null, stripePendingInvoiceId: null });
        });
      });

      describe('when the invoice was paid meanwhile (void refused)', () => {
        beforeEach(() => {
          seedPendingUpgradeInvoice(stripe, paid, PAID_STATUS, guaranteePeriod);
        });

        it('should reject with the 409 plan-changed conflict', async () => {
          await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
        });

        it('should request no refund and leave the plan and its payment untouched', async () => {
          await cancel(paid.trainerId).catch(() => null);

          expect(stripe.refunds.create).not.toHaveBeenCalled();
          expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
          expect(paymentsOf(paid.firstInvoiceId)[0].status).toBe(CONFIRMED);
        });
      });

      it('should void nothing when no upgrade invoice is pending', async () => {
        const plain = seedPaid({ key: 'h', ...guaranteePeriod, paidAt: RECENT_PAYMENT });

        await expect(cancel(plain.trainerId)).resolves.toEqual(REFUNDED_RESULT);

        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      });
    });
  });

  describe('R5: invoicePaymentIntentId reads the paid InvoicePayment', () => {
    it('should return the intent of the paid entry when an earlier entry was canceled', () => {
      const invoice = invoiceWithPayments([invoicePayment(CANCELED_STATUS, OLD_INTENT_ID), invoicePayment(PAID_STATUS, NEW_INTENT_ID)]);

      expect(invoicePaymentIntentId(invoice)).toBe(NEW_INTENT_ID);
    });

    it('should return the id of an expanded payment intent on the paid entry', () => {
      const invoice = invoiceWithPayments([invoicePayment(CANCELED_STATUS, { id: OLD_INTENT_ID }), invoicePayment(PAID_STATUS, { id: NEW_INTENT_ID })]);

      expect(invoicePaymentIntentId(invoice)).toBe(NEW_INTENT_ID);
    });

    it('should return null when no entry is paid', () => {
      const invoice = invoiceWithPayments([invoicePayment(CANCELED_STATUS, OLD_INTENT_ID), invoicePayment(OPEN_STATUS, NEW_INTENT_ID)]);

      expect(invoicePaymentIntentId(invoice)).toBeNull();
    });

    it('should return the intent of a single paid entry', () => {
      const invoice = invoiceWithPayments([invoicePayment(PAID_STATUS, NEW_INTENT_ID)]);

      expect(invoicePaymentIntentId(invoice)).toBe(NEW_INTENT_ID);
    });
  });
});
