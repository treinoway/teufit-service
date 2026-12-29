import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-tier-change-service.js';
import { recordPaidInvoice } from '../../src/services/platform-payment-records.js';
import { cancelPlan } from '../../src/services/platform-subscription-service.js';
import { createBillingCheckout } from '../../src/services/platform-checkout-service.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  amountOf,
  createStripeFake,
  seedStripePaidTrainer,
  stripeCharge,
  stripeCheckoutSession,
  stripeDispute,
  stripeEvent,
  stripeIdsOf,
  stripeInvoice,
  stripeSubscription,
} from '../helpers/stripe-billing-fixtures.js';
import { recordingPrisma, resyncCatalogPrice, useIncludablePayments, useStrictPrices } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { MONTHLY } = ASAAS_CYCLES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { ORPHAN_PAYMENT } = PLATFORM_BILLING_LOG_EVENTS;
const PENDING_UPDATE_EXPIRED = 'customer.subscription.pending_update_expired';
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const NEXT_PERIOD_END = new Date(PERIOD_END.getTime() + 31 * DAY_MS);
const RECENT_PAYMENT = new Date(NOW.getTime() - DAY_MS);
const RECENT_PERIOD_END = new Date(RECENT_PAYMENT.getTime() + 31 * DAY_MS);
const CHECKOUT_OPENED_AT = new Date(NOW.getTime() - 5 * 60 * 1000);
const UPGRADE_INVOICE_ID = 'in_upgrade_a';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_upgrade_a';
const RENEWAL_INVOICE_ID = 'in_renewal_a';
const RENEWAL_PAYMENT_INTENT_ID = 'pi_renewal_a';
const PRORATION_CENTS = 4667;
const NEWER_SESSION_ID = 'cs_reopened_by_the_trainer';
const UNKNOWN_CHARGE_ID = 'ch_nobody_holds';
const UNKNOWN_PAYMENT_INTENT_ID = 'pi_nobody_holds';
const UNKNOWN_DISPUTE_ID = 'dp_nobody_holds';
const OPEN_STATUS = 'open';
const VOID_STATUS = 'void';
const PAID_STATUS = 'paid';
const PAYMENTS_FIELD = 'payments';
const BLOCKED_STUDENTS = 2;

// Builds the proration invoice of an upgrade of the trainer to `tier`, paid (with its payment intent) or still open.
function upgradeInvoiceOf(paid, { status, tier = DIAMOND }) {
  return stripeInvoice({
    id: UPGRADE_INVOICE_ID,
    subscription: paid.stripeSubscriptionId,
    customer: paid.customerId,
    tier,
    amount: PRORATION_CENTS,
    status,
    billingReason: STRIPE_BILLING_REASONS.UPDATE,
    paymentIntent: status === PAID_STATUS ? UPGRADE_PAYMENT_INTENT_ID : null,
    periodStart: NOW,
    periodEnd: PERIOD_END,
    paidAt: status === PAID_STATUS ? NOW : null,
  });
}

// Makes the Stripe subscription of the trainer bill `tier` for the current period, with extra fields (pending_update, latest_invoice).
function holdTierAtStripe(stripe, paid, tier, extra = {}) {
  const subscription = stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId });
  stripe.state.subscriptions.set(paid.stripeSubscriptionId, { ...subscription, ...extra });
}

// Calls of invoices.retrieve that did not expand the payments of the invoice.
function retrievesWithoutPayments(stripe) {
  return stripe.invoices.retrieve.mock.calls.filter(([, params]) => !(Array.isArray(params?.expand) && params.expand.includes(PAYMENTS_FIELD)));
}

// Context of the orphan-payment log of an event, or undefined when it was not logged.
function orphanLogOf(logger, event) {
  return logger.error.mock.calls.map(([context]) => context).find((context) => context?.event === ORPHAN_PAYMENT && context.stripeEventId === event.id);
}

// Wraps the world client so another checkout replaces the session of the row right before the first transaction runs.
function prismaReopeningCheckoutBeforeTransaction(world, trainerId) {
  let raced = false;
  return new Proxy(world.prisma, {
    get(target, property) {
      if (property !== '$transaction') return target[property];
      return async (work, options) => {
        if (!raced) {
          raced = true;
          await target.platformSubscription.updateMany({ where: { trainerId }, data: { stripeCheckoutSessionId: NEWER_SESSION_ID, checkoutPendingSince: NOW } });
        }
        return target.$transaction(work, options);
      };
    },
  });
}

describe('Stripe billing review fixes (stripe-webhook-service, platform-tier-change-service, platform-payment-records, stripe-prices)', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;

  const handle = (event, prisma = world.prisma) => handleStripeEvent(prisma, event, { stripe, emailHandler, logger });
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const paymentsOf = (stripeInvoiceId) => world.rows('platformSubscriptionPayment', { stripeInvoiceId });
  const seedPaid = (spec = {}) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
  const changeTo = (trainerId, tier, prisma = world.prisma) => changeBillingTier(prisma, stripe, trainerId, tier, logger);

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

  describe('invoice payments are includable: read with expand (review #1)', () => {
    describe('invoice.paid of a renewal', () => {
      let paid;
      let renewalEvent;

      beforeEach(() => {
        paid = seedPaid();
        const renewal = stripeInvoice({
          id: RENEWAL_INVOICE_ID,
          subscription: paid.stripeSubscriptionId,
          customer: paid.customerId,
          tier: PRO,
          amount: Math.round(amountOf(PRO, MONTHLY) * 100),
          paymentIntent: RENEWAL_PAYMENT_INTENT_ID,
          periodStart: PERIOD_END,
          periodEnd: NEXT_PERIOD_END,
          paidAt: PERIOD_END,
        });
        stripe.state.invoices.set(RENEWAL_INVOICE_ID, renewal);
        stripe.state.subscriptions.set(
          paid.stripeSubscriptionId,
          stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END, trainerId: paid.trainerId }),
        );
        renewalEvent = stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, renewal);
      });

      it('should expand payments on every invoice it reads', async () => {
        await handle(renewalEvent);

        expect(stripe.invoices.retrieve).toHaveBeenCalled();
        expect(retrievesWithoutPayments(stripe)).toEqual([]);
      });

      it('should store the payment intent of the invoice on its payment row', async () => {
        await handle(renewalEvent);

        expect(paymentsOf(RENEWAL_INVOICE_ID)).toEqual([expect.objectContaining({ status: CONFIRMED, stripePaymentIntentId: RENEWAL_PAYMENT_INTENT_ID })]);
      });
    });

    describe('upgrade paid in the request (no pending_update)', () => {
      let paid;

      beforeEach(() => {
        paid = seedPaid();
        stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, { status: PAID_STATUS }));
        holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
      });

      it('should store the payment intent of the proration invoice', async () => {
        await changeTo(paid.trainerId, DIAMOND);

        expect(paymentsOf(UPGRADE_INVOICE_ID)).toEqual([expect.objectContaining({ isUpgrade: true, tier: DIAMOND, stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID })]);
      });

      it('should expand payments on every invoice it reads', async () => {
        await changeTo(paid.trainerId, DIAMOND);

        expect(retrievesWithoutPayments(stripe)).toEqual([]);
      });
    });

    it('should store the payment intent of a pending upgrade once its invoice.paid arrives', async () => {
      const paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      const invoice = upgradeInvoiceOf(paid, { status: PAID_STATUS });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
      holdTierAtStripe(stripe, paid, DIAMOND);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

      expect(storedRow(paid.trainerId).tier).toBe(DIAMOND);
      expect(paymentsOf(UPGRADE_INVOICE_ID)).toEqual([expect.objectContaining({ stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID })]);
    });

    describe('recordPaidInvoice on a payment row that already exists', () => {
      it('should fill a missing payment intent and keep a single CONFIRMED row', async () => {
        const paid = seedPaid({ payment: { stripePaymentIntentId: null } });
        const invoice = structuredClone(stripe.state.invoices.get(paid.firstInvoiceId));

        await recordPaidInvoice(world.prisma, storedRow(paid.trainerId), invoice, { tier: PRO, billingCycle: MONTHLY, isUpgrade: false, now: NOW });

        expect(paymentsOf(paid.firstInvoiceId)).toEqual([expect.objectContaining({ status: CONFIRMED, stripePaymentIntentId: paid.firstPaymentIntentId })]);
      });

      it('should keep the stored payment intent when the invoice comes without its payments', async () => {
        const paid = seedPaid();
        const { payments: _payments, ...invoiceWithoutPayments } = structuredClone(stripe.state.invoices.get(paid.firstInvoiceId));

        await recordPaidInvoice(world.prisma, storedRow(paid.trainerId), invoiceWithoutPayments, { tier: PRO, billingCycle: MONTHLY, isUpgrade: false, now: NOW });

        expect(paymentsOf(paid.firstInvoiceId)[0].stripePaymentIntentId).toBe(paid.firstPaymentIntentId);
      });
    });

    describe('guarantee refund of a first payment stored without its intent', () => {
      let paid;

      beforeEach(() => {
        paid = seedPaid({ key: 'g', periodStart: RECENT_PAYMENT, periodEnd: RECENT_PERIOD_END, paidAt: RECENT_PAYMENT, payment: { stripePaymentIntentId: null } });
      });

      it('should refund the intent a redelivered invoice.paid filled in', async () => {
        await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, stripe.state.invoices.get(paid.firstInvoiceId)));

        await cancelPlan(world.prisma, stripe, paid.trainerId, logger);

        expect(stripe.refunds.create).toHaveBeenCalledOnce();
        expect(stripe.refunds.create.mock.calls[0][0]).toEqual(expect.objectContaining({ payment_intent: paid.firstPaymentIntentId }));
      });

      it('should never ask Stripe to refund a null payment intent', async () => {
        await cancelPlan(world.prisma, stripe, paid.trainerId, logger).catch(() => null);

        const intents = stripe.refunds.create.mock.calls.map(([params]) => params?.payment_intent);
        expect(intents.filter((intent) => intent !== paid.firstPaymentIntentId)).toEqual([]);
      });
    });
  });

  describe('undo of an unpaid pending upgrade (review #2)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, { status: OPEN_STATUS }));
      holdTierAtStripe(stripe, paid, PRO, { pending_update: { expires_at: 1797600000 }, latest_invoice: UPGRADE_INVOICE_ID });
    });

    it('should void the pending proration invoice so it can no longer be paid', async () => {
      await changeTo(paid.trainerId, PRO);

      expect(stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId)).toEqual([UPGRADE_INVOICE_ID]);
      expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
    });

    it('should clear the pending tier and its invoice from the row', async () => {
      await changeTo(paid.trainerId, PRO);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should void nothing when undoing a pending downgrade', async () => {
      const diamond = seedPaid({ key: 'd', tier: DIAMOND, subscription: { pendingTier: STARTER } });

      await changeTo(diamond.trainerId, DIAMOND);

      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
    });
  });

  describe('a paid subscription_update invoice no change waits for (review #2, #9)', () => {
    it('should adopt the higher tier Stripe bills, with its price and the undo data of the upgrade', async () => {
      const paid = seedPaid();
      const invoice = upgradeInvoiceOf(paid, { status: PAID_STATUS });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
      holdTierAtStripe(stripe, paid, DIAMOND);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

      expect(storedRow(paid.trainerId)).toMatchObject({
        tier: DIAMOND,
        pendingTier: null,
        stripePendingInvoiceId: null,
        priceAmount: amountOf(DIAMOND, MONTHLY),
        upgradedFromTier: PRO,
        upgradePaymentIds: [UPGRADE_INVOICE_ID],
      });
    });

    it('should record its payment as an upgrade to the tier Stripe holds', async () => {
      const paid = seedPaid();
      const invoice = upgradeInvoiceOf(paid, { status: PAID_STATUS });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
      holdTierAtStripe(stripe, paid, DIAMOND);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

      expect(paymentsOf(UPGRADE_INVOICE_ID)).toEqual([
        expect.objectContaining({ status: CONFIRMED, isUpgrade: true, tier: DIAMOND, stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID }),
      ]);
    });

    it('should only record the payment when Stripe bills a lower tier than the row', async () => {
      const paid = seedPaid({ tier: DIAMOND });
      const invoice = upgradeInvoiceOf(paid, { status: PAID_STATUS, tier: PRO });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
      holdTierAtStripe(stripe, paid, PRO);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, priceAmount: amountOf(DIAMOND, MONTHLY) });
      expect(paymentsOf(UPGRADE_INVOICE_ID)).toHaveLength(1);
    });

    it('should only record the payment when Stripe bills the tier the row already has', async () => {
      const paid = seedPaid({ tier: DIAMOND });
      const invoice = upgradeInvoiceOf(paid, { status: PAID_STATUS });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
      holdTierAtStripe(stripe, paid, DIAMOND);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

      expect(storedRow(paid.trainerId).tier).toBe(DIAMOND);
      expect(storedRow(paid.trainerId).upgradedFromTier ?? null).toBeNull();
      expect(paymentsOf(UPGRADE_INVOICE_ID)).toHaveLength(1);
    });
  });

  describe('customer.subscription.pending_update_expired (review #3)', () => {
    let paid;
    let expiredEvent;

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, { status: OPEN_STATUS }));
      holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
      expiredEvent = stripeEvent(PENDING_UPDATE_EXPIRED, stripe.state.subscriptions.get(paid.stripeSubscriptionId));
    });

    it('should keep the tier and clear the pending upgrade and its invoice', async () => {
      await handle(expiredEvent);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should void the pending invoice while it is still open', async () => {
      await handle(expiredEvent);

      expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
    });

    it('should record the event with its type', async () => {
      const result = await handle(expiredEvent);

      expect(result).toEqual({ handled: true });
      expect(world.rows('stripeWebhookEvent')).toEqual([expect.objectContaining({ id: expiredEvent.id, type: PENDING_UPDATE_EXPIRED })]);
    });

    it('should still clear the row when the invoice is no longer open', async () => {
      stripe.state.invoices.get(UPGRADE_INVOICE_ID).status = VOID_STATUS;

      await handle(expiredEvent);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should allow a new tier change afterwards', async () => {
      await handle(expiredEvent);

      await expect(changeTo(paid.trainerId, STARTER)).resolves.toMatchObject({ tier: PRO, pendingTier: STARTER });
    });

    it('should keep a pending downgrade, which waits for no invoice', async () => {
      const diamond = seedPaid({ key: 'd', tier: DIAMOND, subscription: { pendingTier: STARTER } });
      holdTierAtStripe(stripe, diamond, STARTER);

      await handle(stripeEvent(PENDING_UPDATE_EXPIRED, stripe.state.subscriptions.get(diamond.stripeSubscriptionId)));

      expect(storedRow(diamond.trainerId)).toMatchObject({ tier: DIAMOND, pendingTier: STARTER });
    });
  });

  describe('checkout.session.completed that loses the compare-and-set (review #6)', () => {
    it('should log the paid session as an orphan when another checkout replaced it meanwhile', async () => {
      const ids = stripeIdsOf('cas');
      const trainer = seedTrainer(world, {
        key: 'cas',
        subscription: { tier: FREE, stripeCustomerId: ids.customerId, stripeCheckoutSessionId: ids.checkoutSessionId, checkoutPendingSince: CHECKOUT_OPENED_AT },
      });
      stripe.state.subscriptions.set(
        ids.stripeSubscriptionId,
        stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, periodStart: NOW, periodEnd: PERIOD_END, trainerId: trainer.trainerId }),
      );
      const event = stripeEvent(
        STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED,
        stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId: trainer.trainerId }),
      );

      await handle(event, prismaReopeningCheckoutBeforeTransaction(world, trainer.trainerId));

      expect(orphanLogOf(logger, event)).toEqual(expect.objectContaining({ trainerId: trainer.trainerId }));
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null, stripeCheckoutSessionId: NEWER_SESSION_ID });
    });
  });

  describe('refund and dispute of a charge no payment holds (review #7)', () => {
    beforeEach(() => {
      stripe.state.charges.set(UNKNOWN_CHARGE_ID, stripeCharge({ id: UNKNOWN_CHARGE_ID, paymentIntent: UNKNOWN_PAYMENT_INTENT_ID, amount: 7990, amountRefunded: 7990, refunded: true }));
    });

    it('should log charge.refunded as an orphan payment, with the event id and type', async () => {
      const event = stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, stripe.state.charges.get(UNKNOWN_CHARGE_ID));

      await handle(event);

      expect(orphanLogOf(logger, event)).toEqual(expect.objectContaining({ type: STRIPE_EVENT_TYPES.CHARGE_REFUNDED }));
    });

    it('should log charge.dispute.created as an orphan payment, with the event id and type', async () => {
      const event = stripeEvent(STRIPE_EVENT_TYPES.DISPUTE_CREATED, stripeDispute({ id: UNKNOWN_DISPUTE_ID, charge: UNKNOWN_CHARGE_ID, paymentIntent: UNKNOWN_PAYMENT_INTENT_ID, amount: 7990 }));

      await handle(event);

      expect(orphanLogOf(logger, event)).toEqual(expect.objectContaining({ type: STRIPE_EVENT_TYPES.DISPUTE_CREATED }));
    });

    it('should not log an orphan for the refund of a payment it holds', async () => {
      const paid = seedPaid();
      const refundedCharge = { ...stripe.state.charges.get(paid.firstChargeId), refunded: true, amount_refunded: Math.round(paid.amount * 100) };
      stripe.state.charges.set(paid.firstChargeId, refundedCharge);
      const event = stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, refundedCharge);

      await handle(event);

      expect(paymentsOf(paid.firstInvoiceId)[0].status).toBe(REFUNDED);
      expect(orphanLogOf(logger, event)).toBeUndefined();
    });
  });

  describe('price cache after a catalog re-sync (review #8)', () => {
    beforeEach(() => {
      useStrictPrices(stripe);
    });

    it('should re-resolve the price of a checkout once Stripe says the cached price is gone', async () => {
      const trainer = seedTrainer(world, { key: 'c', subscription: { tier: FREE } });
      const checkout = () => createBillingCheckout(world.prisma, stripe, { trainerId: trainer.trainerId, tier: PRO });
      await checkout();
      const resyncedPriceId = resyncCatalogPrice(stripe, stripe.checkout.sessions.create.mock.calls[0][0].line_items[0].price);
      await checkout().catch(() => null);

      const outcome = await checkout().catch((error) => error);

      expect(outcome).toEqual(expect.objectContaining({ checkoutUrl: expect.any(String) }));
      expect(stripe.checkout.sessions.create.mock.calls.at(-1)[0].line_items[0].price).toBe(resyncedPriceId);
    });

    it('should re-resolve the price of a tier change once Stripe says the cached price is gone', async () => {
      const paid = seedPaid();
      await changeTo(paid.trainerId, STARTER);
      await changeTo(paid.trainerId, PRO);
      const resyncedPriceId = resyncCatalogPrice(stripe, stripe.subscriptions.update.mock.calls[0][1].items[0].price);
      await changeTo(paid.trainerId, STARTER).catch(() => null);

      const outcome = await changeTo(paid.trainerId, STARTER).catch((error) => error);

      expect(outcome).toEqual(expect.objectContaining({ pendingTier: STARTER }));
      expect(stripe.subscriptions.update.mock.calls.at(-1)[1].items[0].price).toBe(resyncedPriceId);
    });
  });

  describe('upgrade paid in the request (review #9)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid();
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, { status: PAID_STATUS }));
      holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
    });

    it('should apply the tier, record its payment and bring the students back in one transaction', async () => {
      for (let index = 0; index < BLOCKED_STUDENTS; index += 1) seedStudent(world, paid.trainerId, `student-${index}`, { activeOnPlan: false });
      const recorder = recordingPrisma(world.prisma);
      const baseUpdate = stripe.subscriptions.update.getMockImplementation();
      stripe.subscriptions.update.mockImplementation(async (...args) => {
        const result = await baseUpdate(...args);
        recorder.mark('stripe-accepted');
        return result;
      });

      await changeTo(paid.trainerId, DIAMOND, recorder.prisma);

      const afterStripe = recorder.log.slice(recorder.log.findIndex((entry) => entry.kind === 'mark') + 1).filter((entry) => entry.kind === 'write');
      expect(afterStripe.some((write) => write.model === 'platformSubscription' && write.args?.data?.tier === DIAMOND)).toBe(true);
      expect(afterStripe.some((write) => write.model === 'platformSubscriptionPayment')).toBe(true);
      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(BLOCKED_STUDENTS);
      expect([...new Set(afterStripe.map((write) => write.scope))]).toEqual([expect.stringMatching(/^tx-/)]);
    });

    it('should adopt the tier Stripe holds when the plan changed meanwhile and the invoice.paid of that upgrade arrives', async () => {
      const baseUpdate = stripe.subscriptions.update.getMockImplementation();
      stripe.subscriptions.update.mockImplementation(async (...args) => {
        const result = await baseUpdate(...args);
        await world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: { pendingTier: null } });
        return result;
      });
      await changeTo(paid.trainerId, DIAMOND).catch(() => null);
      const tierAfterLostRace = storedRow(paid.trainerId).tier;

      await handle(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, stripe.state.invoices.get(UPGRADE_INVOICE_ID)));

      expect(tierAfterLostRace).toBe(PRO);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, pendingTier: null, priceAmount: amountOf(DIAMOND, MONTHLY) });
      expect(paymentsOf(UPGRADE_INVOICE_ID)).toEqual([expect.objectContaining({ isUpgrade: true, tier: DIAMOND, stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID })]);
    });
  });
});
