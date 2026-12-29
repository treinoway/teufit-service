import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-tier-change-service.js';
import { cancelPlan } from '../../src/services/platform-subscription-service.js';
import { PLATFORM_BILLING_LOG_EVENTS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { STRIPE_ERRORS, STRIPE_EVENT_TYPES } from '../../src/constants/stripe-billing.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, DAY_MS, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  createStripeFake,
  seedStripePaidTrainer,
  stripeApiError,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const MINUTE_MS = 60 * 1000;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const ABANDONED_CLAIM_AT = new Date(NOW.getTime() - 11 * MINUTE_MS);
const SETTLING_CLAIM_AT = new Date(NOW.getTime() - 2 * MINUTE_MS);
const UPGRADE_INVOICE_ID = 'in_upgrade_d';
const RACING_UPGRADE_INVOICE_ID = 'in_racing_upgrade_d';
const PRORATION_CENTS = 4667;
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000 });
const OPEN_STATUS = 'open';
const PAID_STATUS = 'paid';
const VOID_STATUS = 'void';
const PLAN_CHANGED_CONFLICT = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
});
const CHANGE_NOT_ALLOWED = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.status,
  error: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.messageCode,
});
const STRIPE_API_FAILURE = Object.freeze({
  httpStatus: STRIPE_ERRORS.API_FAILED.status,
  error: STRIPE_ERRORS.API_FAILED.code,
  messageCode: STRIPE_ERRORS.API_FAILED.messageCode,
});
const UNDONE_UPGRADE_RESULT = Object.freeze({ tier: PRO, pendingTier: null });
const SCHEDULED_CANCELLATION_RESULT = Object.freeze({ cancelAtPeriodEnd: true, refunded: false });
const NO_PENDING_ROW = Object.freeze({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
const CANCELLED_ROW = Object.freeze({ ...NO_PENDING_ROW, cancelAtPeriodEnd: true });

// Builds the proration invoice of an upgrade of the trainer to DIAMOND, open or already paid.
function upgradeInvoiceOf(paid, status) {
  return stripeInvoice({
    id: UPGRADE_INVOICE_ID,
    subscription: paid.stripeSubscriptionId,
    customer: paid.customerId,
    tier: DIAMOND,
    amount: PRORATION_CENTS,
    status,
    billingReason: STRIPE_BILLING_REASONS.UPDATE,
    periodStart: NOW,
    periodEnd: PERIOD_END,
    paidAt: status === PAID_STATUS ? NOW : null,
  });
}

// Makes the Stripe subscription of the trainer bill `tier`, with extra fields (pending_update, latest_invoice, cancel_at_period_end).
function holdTierAtStripe(stripe, paid, tier, extra = {}) {
  const subscription = stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId });
  stripe.state.subscriptions.set(paid.stripeSubscriptionId, { ...subscription, ...extra });
}

// Seeds the open proration invoice of a DIAMOND upgrade, with the subscription still on PRO and its pending update.
function seedOpenUpgradeAtStripe(stripe, paid) {
  stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, OPEN_STATUS));
  holdTierAtStripe(stripe, paid, PRO, { pending_update: PENDING_UPDATE, latest_invoice: UPGRADE_INVOICE_ID });
}

// Leaves the Stripe subscription as if the upgrade request never reached it: PRO, no pending update, the first invoice as the latest.
function seedUntouchedAtStripe(stripe, paid) {
  holdTierAtStripe(stripe, paid, PRO, { latest_invoice: paid.firstInvoiceId });
}

// Seeds the upgrade as applied at Stripe: the proration invoice paid and the subscription billing DIAMOND, no pending update.
function seedPaidUpgradeAtStripe(stripe, paid) {
  stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoiceOf(paid, PAID_STATUS));
  holdTierAtStripe(stripe, paid, DIAMOND, { latest_invoice: UPGRADE_INVOICE_ID });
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

// Wraps subscriptions.update so `afterSchedule` runs once Stripe accepted cancel_at_period_end true, before the request writes the row.
function runAfterScheduledCancellation(stripe, afterSchedule) {
  const baseUpdate = stripe.subscriptions.update.getMockImplementation();
  stripe.subscriptions.update.mockImplementation(async (id, params, options) => {
    const result = await baseUpdate(id, params, options);
    if (params?.cancel_at_period_end === true) await afterSchedule();
    return result;
  });
}

// Makes Stripe refuse the rollback (cancel_at_period_end false) with an API error.
function refuseRollback(stripe) {
  const scheduledUpdate = stripe.subscriptions.update.getMockImplementation();
  stripe.subscriptions.update.mockImplementation(async (id, params, options) => {
    if (params?.cancel_at_period_end === false) throw stripeApiError();
    return scheduledUpdate(id, params, options);
  });
}

// Invoice ids the fake was asked to void, in call order.
function voidedInvoiceIds(stripe) {
  return stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId);
}

// Values of cancel_at_period_end the request sent to Stripe, in call order.
function cancelAtPeriodEndValues(stripe) {
  return stripe.subscriptions.update.mock.calls.filter(([, params]) => params && 'cancel_at_period_end' in params).map(([, params]) => params.cancel_at_period_end);
}

// Number of calls the request made to the Stripe methods a plan change or cancel can reach.
function stripeCallCount(stripe) {
  const methods = [stripe.subscriptions.retrieve, stripe.subscriptions.update, stripe.subscriptions.cancel, stripe.invoices.retrieve, stripe.invoices.voidInvoice, stripe.refunds.create];
  return methods.reduce((total, method) => total + method.mock.calls.length, 0);
}

describe('Stripe billing review fixes, fourth round (G1-G5) of platform-tier-change-service and platform-subscription-service', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;

  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const seedPaid = (spec = {}) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
  const seedClaim = (updatedAt) => seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: null, updatedAt } });
  const changeTo = (trainerId, tier) => changeBillingTier(world.prisma, stripe, trainerId, tier, logger);
  const undo = (trainerId) => changeTo(trainerId, PRO);
  const cancel = (trainerId) => cancelPlan(world.prisma, stripe, trainerId, logger);
  const handle = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler, logger });
  const moveRow = (trainerId, data) => world.prisma.platformSubscription.updateMany({ where: { trainerId }, data });
  const deliverSubscriptionUpdated = (paid) => handle(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, stripe.state.subscriptions.get(paid.stripeSubscriptionId)));
  const operations = [
    ['undo (change back to the current tier)', (trainerId) => undo(trainerId)],
    ['cancel outside the guarantee', (trainerId) => cancel(trainerId)],
  ];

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

  describe('G1: settling upgrade claim (pendingTier DIAMOND, no invoice id) abandoned more than 10 minutes ago', () => {
    describe('undo when Stripe holds a pending update with an open latest invoice', () => {
      let paid;

      beforeEach(() => {
        paid = seedClaim(ABANDONED_CLAIM_AT);
        seedOpenUpgradeAtStripe(stripe, paid);
      });

      it('should answer the current tier with nothing pending instead of a 409', async () => {
        await expect(undo(paid.trainerId)).resolves.toEqual(UNDONE_UPGRADE_RESULT);
      });

      it('should void the latest invoice of the Stripe subscription', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(voidedInvoiceIds(stripe)).toEqual([UPGRADE_INVOICE_ID]);
        expect(stripe.state.invoices.get(UPGRADE_INVOICE_ID).status).toBe(VOID_STATUS);
      });

      it('should clear the abandoned claim from the row', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject(NO_PENDING_ROW);
      });

      it('should not update the Stripe subscription', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe('undo when Stripe has no pending update and still bills the current tier', () => {
      let paid;

      beforeEach(() => {
        paid = seedClaim(ABANDONED_CLAIM_AT);
        seedUntouchedAtStripe(stripe, paid);
      });

      it('should answer the current tier with nothing pending instead of a 409', async () => {
        await expect(undo(paid.trainerId)).resolves.toEqual(UNDONE_UPGRADE_RESULT);
      });

      it('should clear the abandoned claim from the row', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject(NO_PENDING_ROW);
      });

      it('should neither void an invoice nor update the Stripe subscription', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });

    describe.each([
      ['Stripe holds a pending update with an open latest invoice', seedOpenUpgradeAtStripe, [UPGRADE_INVOICE_ID]],
      ['Stripe has no pending update and still bills the current tier', seedUntouchedAtStripe, []],
    ])('cancel outside the guarantee when %s', (_label, arrangeStripe, expectedVoids) => {
      let paid;

      beforeEach(() => {
        paid = seedClaim(ABANDONED_CLAIM_AT);
        arrangeStripe(stripe, paid);
      });

      it('should schedule the cancellation instead of answering 409', async () => {
        await expect(cancel(paid.trainerId)).resolves.toEqual(SCHEDULED_CANCELLATION_RESULT);
      });

      it('should mark the row cancelled at the end of the period with no pending change', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject(CANCELLED_ROW);
      });

      it('should send exactly one cancel_at_period_end true to Stripe, with no rollback', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(cancelAtPeriodEndValues(stripe)).toEqual([true]);
      });

      it('should void only the invoice of the pending update, if any', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(voidedInvoiceIds(stripe)).toEqual(expectedVoids);
      });
    });

    describe('a new change to another tier (behaviour of today, kept as a guard)', () => {
      let paid;
      let before;

      beforeEach(() => {
        paid = seedClaim(ABANDONED_CLAIM_AT);
        seedOpenUpgradeAtStripe(stripe, paid);
        before = storedRow(paid.trainerId);
      });

      it('should still reject a downgrade with the 409 change-not-allowed', async () => {
        await expect(changeTo(paid.trainerId, STARTER)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
      });

      it('should make no Stripe call and leave the row untouched', async () => {
        await changeTo(paid.trainerId, STARTER).catch(() => null);

        expect(stripeCallCount(stripe)).toBe(0);
        expect(storedRow(paid.trainerId)).toEqual(before);
      });
    });

    describe.each(operations)('guard: %s while the claim is only 2 minutes old', (_label, run) => {
      let paid;
      let before;

      beforeEach(() => {
        paid = seedClaim(SETTLING_CLAIM_AT);
        seedOpenUpgradeAtStripe(stripe, paid);
        before = storedRow(paid.trainerId);
      });

      it('should still reject with the 409 plan-changed conflict', async () => {
        await expect(run(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should make no Stripe call', async () => {
        await run(paid.trainerId).catch(() => null);

        expect(stripeCallCount(stripe)).toBe(0);
      });

      it('should leave the row untouched', async () => {
        await run(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toEqual(before);
      });
    });

    describe.each(operations)('%s when the recovery hits a Stripe API failure', (_label, run) => {
      describe.each([
        ['reading the Stripe subscription', (fake) => fake.subscriptions.retrieve.mockRejectedValue(stripeApiError())],
        ['voiding the latest invoice', (fake) => fake.invoices.voidInvoice.mockRejectedValue(stripeApiError())],
      ])('while %s', (_step, failStep) => {
        let paid;
        let before;

        beforeEach(() => {
          paid = seedClaim(ABANDONED_CLAIM_AT);
          seedOpenUpgradeAtStripe(stripe, paid);
          failStep(stripe);
          before = storedRow(paid.trainerId);
        });

        it('should reject with the 502 Stripe failure', async () => {
          await expect(run(paid.trainerId)).rejects.toMatchObject(STRIPE_API_FAILURE);
        });

        it('should leave the row untouched and not schedule the cancellation', async () => {
          await run(paid.trainerId).catch(() => null);

          expect(storedRow(paid.trainerId)).toEqual(before);
          expect(cancelAtPeriodEndValues(stripe)).toEqual([]);
        });
      });
    });

    describe.each(operations)('%s when the upgrade invoice was already paid (Stripe now bills DIAMOND)', (_label, run) => {
      let paid;
      let before;

      beforeEach(() => {
        paid = seedClaim(ABANDONED_CLAIM_AT);
        seedPaidUpgradeAtStripe(stripe, paid);
        before = storedRow(paid.trainerId);
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(run(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should leave the row untouched for the webhook to apply the upgrade', async () => {
        await run(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toEqual(before);
      });

      it('should neither void an invoice nor update the Stripe subscription', async () => {
        await run(paid.trainerId).catch(() => null);

        expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
        expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('G2: scheduled cancellation (outside the guarantee) with a pending upgrade invoice', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      seedOpenUpgradeAtStripe(stripe, paid);
    });

    describe.each([
      ['another writer cleared the pending change', () => moveRow(paid.trainerId, { pendingTier: null, stripePendingInvoiceId: null })],
      [
        'the real customer.subscription.updated webhook cleared the pending change',
        async () => {
          holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
          await deliverSubscriptionUpdated(paid);
        },
      ],
    ])('when the void succeeds and %s before the row write', (_label, clearRow) => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, clearRow);
      });

      it('should schedule the cancellation', async () => {
        await expect(cancel(paid.trainerId)).resolves.toEqual(SCHEDULED_CANCELLATION_RESULT);
      });

      it('should send exactly one cancel_at_period_end true to Stripe, with no rollback', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(cancelAtPeriodEndValues(stripe)).toEqual([true]);
      });

      it('should mark the row cancelled at the end of the period with no pending change', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject(CANCELLED_ROW);
      });
    });

    describe('when a new pending tier lands on the row while Stripe schedules the cancellation', () => {
      beforeEach(() => {
        runAfterScheduledCancellation(stripe, () => moveRow(paid.trainerId, { pendingTier: STARTER, stripePendingInvoiceId: null }));
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should roll the cancellation back at Stripe exactly once, after scheduling it', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(cancelAtPeriodEndValues(stripe)).toEqual([true, false]);
        expect(stripe.state.subscriptions.get(paid.stripeSubscriptionId).cancel_at_period_end).toBe(false);
      });

      it('should not mark the row cancelled', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ cancelAtPeriodEnd: false, pendingTier: STARTER });
      });
    });

    describe('when the row moves and Stripe refuses the rollback', () => {
      beforeEach(() => {
        runAfterScheduledCancellation(stripe, () => moveRow(paid.trainerId, { pendingTier: STARTER, stripePendingInvoiceId: null }));
        refuseRollback(stripe);
      });

      it('should still reject with the 409 plan-changed conflict', async () => {
        await expect(cancel(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should log one error with the trainer, the Stripe subscription and a billing log event (G5)', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(logger.error).toHaveBeenCalledOnce();
        const [context] = logger.error.mock.calls[0];
        expect(context).toMatchObject({ trainerId: paid.trainerId, stripeSubscriptionId: paid.stripeSubscriptionId });
        expect(Object.values(PLATFORM_BILLING_LOG_EVENTS)).toContain(context.event);
      });
    });
  });

  describe('G3: undo of a pending upgrade when, after the void, a webhook cleared the row and a new upgrade request claimed it again', () => {
    let paid;

    const claimAgain = () => moveRow(paid.trainerId, { pendingTier: DIAMOND, stripePendingInvoiceId: null });

    beforeEach(() => {
      paid = seedPaid({ subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });
      seedOpenUpgradeAtStripe(stripe, paid);
    });

    describe.each([
      ['another writer', () => claimAgain()],
      [
        'the real customer.subscription.updated webhook',
        async () => {
          holdTierAtStripe(stripe, paid, PRO, { latest_invoice: UPGRADE_INVOICE_ID });
          await deliverSubscriptionUpdated(paid);
          await claimAgain();
        },
      ],
    ])('when %s cleared the row before the new claim', (_label, clearAndClaim) => {
      beforeEach(() => {
        runAfterFirstVoid(stripe, clearAndClaim);
      });

      it('should reject with the 409 plan-changed conflict', async () => {
        await expect(undo(paid.trainerId)).rejects.toMatchObject(PLAN_CHANGED_CONFLICT);
      });

      it('should keep the claim of the new upgrade request on the row', async () => {
        await undo(paid.trainerId).catch(() => null);

        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: null });
      });
    });
  });

  describe('G4: cancel outside the guarantee of a plan already cancelled at the end of the period', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ subscription: { cancelAtPeriodEnd: true } });
      holdTierAtStripe(stripe, paid, PRO, { cancel_at_period_end: true });
    });

    it('should answer the scheduled cancellation', async () => {
      await expect(cancel(paid.trainerId)).resolves.toEqual(SCHEDULED_CANCELLATION_RESULT);
    });

    it('should not update the Stripe subscription at all', async () => {
      await cancel(paid.trainerId).catch(() => null);

      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('should keep the row cancelled at the end of the period', async () => {
      await cancel(paid.trainerId).catch(() => null);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
    });

    describe('when the row moves during the request', () => {
      beforeEach(() => {
        runAfterScheduledCancellation(stripe, () => moveRow(paid.trainerId, { stripePendingInvoiceId: RACING_UPGRADE_INVOICE_ID }));
      });

      it('should not reverse the earlier cancellation at Stripe', async () => {
        await cancel(paid.trainerId).catch(() => null);

        expect(stripe.state.subscriptions.get(paid.stripeSubscriptionId).cancel_at_period_end).toBe(true);
        expect(cancelAtPeriodEndValues(stripe)).not.toContain(false);
      });
    });
  });
});
