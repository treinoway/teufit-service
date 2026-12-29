import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  NO_BILLING_TERMS,
  cancelStripeSubscriptionQuietly,
  refundUnderGuarantee,
  repriceAfterUpgradeUndone,
  revokeCurrentPeriod,
  stillOnPaidSubscription,
  undoRefundedUpgrade,
} from '../../src/services/platform-refund-service.js';
import {
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  NO_UPGRADE_TO_UNDO,
  PLAN_LIMITS,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, activeStudentIds, createLogger, enableBilling, restoreBillingConfig, seedStudent, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  PRORATION,
  amountOf,
  createStripeFake,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  stripeApiError,
  stripeMissingError,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2026-12-05T15:00:00.000Z');
const PERIOD_END = new Date('2027-01-05T15:00:00.000Z');
const NOW = new Date(PERIOD_START.getTime() + 2 * DAY_MS);
const STORED_WINDOW = new Date(NOW.getTime() + 5 * DAY_MS);
const FIRST_PAYMENT_ROW_ID = 'payment-a-first';
const UPGRADE_INVOICE_ID = 'in_refund_upgrade_1';
const SECOND_UPGRADE_INVOICE_ID = 'in_refund_upgrade_2';
const GRANDFATHERED_PRO_PRICE = 69.9;
const STUDENT_COUNT = 12;
const CHECKOUT_CONFLICT = {
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
};
const REFUND_FAILED = {
  httpStatus: PLATFORM_PLAN_ERRORS.REFUND_FAILED.status,
  error: PLATFORM_PLAN_ERRORS.REFUND_FAILED.code,
  messageCode: PLATFORM_PLAN_ERRORS.REFUND_FAILED.messageCode,
};

describe('platform-refund-service', () => {
  let world;
  let stripe;
  let logger;
  let paid;

  const storedSubscription = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const storedPayment = (id = FIRST_PAYMENT_ROW_ID) => world.row('platformSubscriptionPayment', { id });
  const loggedEvents = (level) => logger[level].mock.calls.map(([context]) => context?.event).filter(Boolean);
  const seedPaid = (spec = {}) => {
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
    return paid;
  };
  const seedStudents = (count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, paid.trainerId, `student-${String(index).padStart(2, '0')}`, { activeOnPlan: true, lastWorkoutAt: new Date(NOW.getTime() - index * DAY_MS) });
    }
  };
  const seedUpgradeCharge = (invoiceId, rowId = `payment-${invoiceId}`) =>
    world.insert('platformSubscriptionPayment', {
      id: rowId,
      subscriptionId: paid.subscriptionRowId,
      stripeInvoiceId: invoiceId,
      stripePaymentIntentId: `pi_${invoiceId}`,
      amount: 40,
      billingType: 'CREDIT_CARD',
      status: CONFIRMED,
      dueDate: NOW,
      paidAt: NOW,
      tier: DIAMOND,
      billingCycle: null,
      isUpgrade: true,
      createdAt: NOW,
    });
  const seedUpgradedPlan = ({ fromTier = PRO, fromPrice = amountOf(PRO), invoices = [UPGRADE_INVOICE_ID], subscription = {}, cycle = MONTHLY, founder = false } = {}) => {
    seedPaid({ tier: DIAMOND, cycle, founder, subscription: { upgradedFromTier: fromTier, upgradedFromPrice: fromPrice, upgradePaymentIds: invoices, ...subscription } });
    return invoices.map((invoiceId) => seedUpgradeCharge(invoiceId));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    useStripeConfig();
    enableBilling();
    world = createBillingWorld();
    stripe = createStripeFake();
    logger = createLogger();
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
    restoreStripeConfig();
  });

  describe('NO_BILLING_TERMS', () => {
    it('should clear the cycle, the price, the pending change and the upgrade to undo', () => {
      expect(NO_BILLING_TERMS).toEqual({
        billingCycle: null,
        priceAmount: null,
        pendingTier: null,
        pendingUpgradePaymentId: null,
        stripePendingInvoiceId: null,
        ...NO_UPGRADE_TO_UNDO,
      });
    });

    it('should be frozen', () => {
      expect(Object.isFrozen(NO_BILLING_TERMS)).toBe(true);
    });
  });

  describe('stillOnPaidSubscription', () => {
    it('should match the row by id and by both provider subscriptions with no checkout pending', () => {
      expect(stillOnPaidSubscription({ id: 'platsub-x', stripeSubscriptionId: 'sub_x', asaasSubscriptionId: undefined })).toEqual({
        id: 'platsub-x',
        stripeSubscriptionId: 'sub_x',
        asaasSubscriptionId: null,
        checkoutPendingSince: null,
      });
    });
  });

  describe('cancelStripeSubscriptionQuietly', () => {
    it('should cancel the subscription at Stripe', async () => {
      seedPaid();

      await cancelStripeSubscriptionQuietly(stripe, paid.stripeSubscriptionId, logger);

      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(paid.stripeSubscriptionId);
    });

    it.each([
      ['no Stripe client', () => null, 'sub_x'],
      ['no subscription id', () => stripe, null],
    ])('should do nothing with %s', async (_label, client, subscriptionId) => {
      await cancelStripeSubscriptionQuietly(client(), subscriptionId, logger);

      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('should stay quiet when Stripe no longer knows the subscription', async () => {
      stripe.subscriptions.cancel.mockRejectedValueOnce(stripeMissingError('sub_gone'));

      await expect(cancelStripeSubscriptionQuietly(stripe, 'sub_gone', logger)).resolves.toBeUndefined();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should not throw and log subscription_not_deleted with the id when Stripe fails', async () => {
      stripe.subscriptions.cancel.mockRejectedValueOnce(stripeApiError());

      await expect(cancelStripeSubscriptionQuietly(stripe, 'sub_fail', logger)).resolves.toBeUndefined();
      expect(loggedEvents('error')).toEqual([PLATFORM_BILLING_LOG_EVENTS.SUBSCRIPTION_NOT_DELETED]);
      expect(logger.error.mock.calls[0][0]).toMatchObject({ stripeSubscriptionId: 'sub_fail' });
    });
  });

  describe('revokeCurrentPeriod', () => {
    it('should move a paid tier whose current payment was revoked to FREE, release the link and answer the subscription to cancel', async () => {
      seedPaid();

      const result = await revokeCurrentPeriod(world.prisma, storedPayment(), logger);

      expect(result).toEqual({ revoked: true, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(storedSubscription()).toMatchObject({ tier: FREE, stripeSubscriptionId: null, billingCycle: null, priceAmount: null, founderPricing: false });
    });

    it.each([
      ['a founder plan', { founder: true }],
      ['a founder plan with a stored window', { founder: true, subscription: { founderEligibleUntil: STORED_WINDOW } }],
      ['a STARTER plan with a stored window', { tier: STARTER, subscription: { founderEligibleUntil: STORED_WINDOW } }],
    ])('should leave no founder window after revoking %s', async (_label, spec) => {
      seedPaid(spec);

      await revokeCurrentPeriod(world.prisma, storedPayment(), logger);

      expect(storedSubscription()).toMatchObject({ tier: FREE, founderPricing: false, founderEligibleUntil: null });
    });

    it('should keep active only the students the FREE plan allows, the most recently active', async () => {
      seedPaid();
      seedStudents(STUDENT_COUNT);

      await revokeCurrentPeriod(world.prisma, storedPayment(), logger);

      expect(activeStudentIds(world, paid.trainerId)).toEqual(['student-00', 'student-01', 'student-02']);
    });

    it('should keep the tier when the payment paid a previous period', async () => {
      seedPaid();
      const previous = { ...storedPayment(), dueDate: new Date(PERIOD_START.getTime() - 31 * DAY_MS) };

      await expect(revokeCurrentPeriod(world.prisma, previous, logger)).resolves.toEqual({ revoked: false, stripeSubscriptionId: null });
      expect(storedSubscription().tier).toBe(PRO);
    });

    it('should answer not revoked when the row is not on a paid tier', async () => {
      seedPaid({ subscription: { tier: FREE } });

      await expect(revokeCurrentPeriod(world.prisma, storedPayment(), logger)).resolves.toEqual({ revoked: false, stripeSubscriptionId: null });
    });

    it('should answer not revoked when no row holds the payment', async () => {
      await expect(revokeCurrentPeriod(world.prisma, { id: 'payment-x', subscriptionId: 'platsub-missing', dueDate: NOW }, logger)).resolves.toEqual({
        revoked: false,
        stripeSubscriptionId: null,
      });
    });

    it('should revoke a plan still billed through Asaas without a Stripe subscription to cancel', async () => {
      seedTrainer(world, { key: 'legacy', subscription: { tier: PRO, asaasSubscriptionId: 'sub_legacy', currentPeriodStart: PERIOD_START, currentPeriodEnd: PERIOD_END } });
      const payment = { id: 'payment-legacy', subscriptionId: 'platsub-legacy', dueDate: PERIOD_START };

      await expect(revokeCurrentPeriod(world.prisma, payment, logger)).resolves.toEqual({ revoked: true, stripeSubscriptionId: null });
      expect(world.row('platformSubscription', { trainerId: 'trainer-legacy' })).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });

    it('should leave a row with an open checkout alone (it no longer holds a paid subscription)', async () => {
      seedPaid({ subscription: { checkoutPendingSince: NOW } });

      await expect(revokeCurrentPeriod(world.prisma, storedPayment(), logger)).resolves.toMatchObject({ revoked: false });
      expect(storedSubscription().tier).toBe(PRO);
    });
  });

  describe('undoRefundedUpgrade', () => {
    it('should put the plan back on the tier the period started on, at the stored price, and forget the upgrade', async () => {
      const [charge] = seedUpgradedPlan({ fromPrice: GRANDFATHERED_PRO_PRICE });

      const result = await undoRefundedUpgrade(world.prisma, charge, logger);

      expect(result.matched).toBe(true);
      expect(result.undone).toMatchObject({ upgradedFromTier: PRO });
      expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: GRANDFATHERED_PRO_PRICE, ...NO_UPGRADE_TO_UNDO });
    });

    it('should never send the plan to FREE: link, cycle and period stay', async () => {
      const [charge] = seedUpgradedPlan();

      await undoRefundedUpgrade(world.prisma, charge, logger);

      expect(storedSubscription()).toMatchObject({
        stripeSubscriptionId: paid.stripeSubscriptionId,
        billingCycle: MONTHLY,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
      });
    });

    it('should drop a scheduled downgrade and a pending upgrade', async () => {
      const [charge] = seedUpgradedPlan({ subscription: { pendingTier: STARTER, stripePendingInvoiceId: 'in_pending' } });

      await undoRefundedUpgrade(world.prisma, charge, logger);

      expect(storedSubscription()).toMatchObject({ pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should keep only the students the cap of the starting tier allows', async () => {
      const [charge] = seedUpgradedPlan({ fromTier: STARTER, fromPrice: amountOf(STARTER) });
      seedStudents(STUDENT_COUNT);

      await undoRefundedUpgrade(world.prisma, charge, logger);

      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(PLAN_LIMITS.STARTER.studentCap);
    });

    it('should restore the starting tier from any charge of the memory, and the other charge then changes nothing', async () => {
      const [first, second] = seedUpgradedPlan({ fromTier: STARTER, fromPrice: amountOf(STARTER), invoices: [UPGRADE_INVOICE_ID, SECOND_UPGRADE_INVOICE_ID] });

      const byTheSecond = await undoRefundedUpgrade(world.prisma, second, logger);
      const byTheFirst = await undoRefundedUpgrade(world.prisma, first, logger);

      expect(byTheSecond.undone).not.toBeNull();
      expect(byTheFirst).toEqual({ matched: false, undone: null });
      expect(storedSubscription()).toMatchObject({ tier: STARTER, priceAmount: amountOf(STARTER) });
    });

    it('should answer not matched when no plan remembers the charge', async () => {
      seedPaid();
      const stray = seedUpgradeCharge('in_not_remembered');

      await expect(undoRefundedUpgrade(world.prisma, stray, logger)).resolves.toEqual({ matched: false, undone: null });
      expect(storedSubscription().tier).toBe(PRO);
    });

    it('should answer not matched for a charge without a Stripe invoice', async () => {
      await expect(undoRefundedUpgrade(world.prisma, { id: 'payment-legacy', stripeInvoiceId: null }, logger)).resolves.toEqual({ matched: false, undone: null });
    });

    it('should answer not matched when the tier it came from is not a paid tier', async () => {
      const [charge] = seedUpgradedPlan({ fromTier: BETA, fromPrice: null });

      await expect(undoRefundedUpgrade(world.prisma, charge, logger)).resolves.toEqual({ matched: false, undone: null });
      expect(storedSubscription().tier).toBe(DIAMOND);
    });

    it('should answer matched without undoing anything when the plan no longer holds its paid subscription', async () => {
      const [charge] = seedUpgradedPlan({ subscription: { checkoutPendingSince: NOW } });

      await expect(undoRefundedUpgrade(world.prisma, charge, logger)).resolves.toEqual({ matched: true, undone: null });
      expect(storedSubscription().tier).toBe(DIAMOND);
    });
  });

  describe('repriceAfterUpgradeUndone', () => {
    it('should switch the Stripe subscription back to the price of the starting tier without proration', async () => {
      seedUpgradedPlan();

      await repriceAfterUpgradeUndone(stripe, storedSubscription(), logger);

      expect(stripe.subscriptions.update).toHaveBeenCalledWith(paid.stripeSubscriptionId, {
        items: [expect.objectContaining({ price: priceIdOf(PRO, MONTHLY) })],
        proration_behavior: PRORATION.NONE,
      });
    });

    it('should use the founder price of the cycle for a founder plan', async () => {
      seedUpgradedPlan({ cycle: YEARLY, founder: true, subscription: { founderPricing: true } });

      await repriceAfterUpgradeUndone(stripe, storedSubscription(), logger);

      expect(stripe.subscriptions.update.mock.calls[0][1].items[0].price).toBe(priceIdOf(PRO, YEARLY, true));
    });

    it('should not throw and log reprice_failed when Stripe refuses', async () => {
      seedUpgradedPlan();
      stripe.subscriptions.update.mockRejectedValueOnce(stripeApiError());

      await expect(repriceAfterUpgradeUndone(stripe, storedSubscription(), logger)).resolves.toBeUndefined();
      expect(loggedEvents('error')).toEqual([PLATFORM_BILLING_LOG_EVENTS.REPRICE_FAILED]);
    });
  });

  describe('refundUnderGuarantee', () => {
    const refund = () => refundUnderGuarantee(world.prisma, stripe, { subscription: storedSubscription(), paymentRow: storedPayment() }, logger);

    it('should refund the payment intent with one idempotency key per payment', async () => {
      seedPaid();

      await refund();

      expect(stripe.refunds.create).toHaveBeenCalledWith({ payment_intent: paid.firstPaymentIntentId }, { idempotencyKey: `teufit:refund:${FIRST_PAYMENT_ROW_ID}` });
    });

    it('should mark the payment REFUNDED, move the plan to FREE and cancel the Stripe subscription now', async () => {
      seedPaid();

      await refund();

      expect(storedPayment().status).toBe(REFUNDED);
      expect(storedSubscription()).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
      expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(paid.stripeSubscriptionId);
    });

    it('should throw 409 and not call Stripe when the payment is no longer CONFIRMED', async () => {
      seedPaid({ payment: { status: REFUNDED } });

      await expect(refund()).rejects.toMatchObject(CHECKOUT_CONFLICT);
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    });

    it('should throw 502 refundFailed, put the payment back to CONFIRMED and keep the plan when Stripe refuses', async () => {
      seedPaid();
      stripe.refunds.create.mockRejectedValueOnce(stripeApiError());

      await expect(refund()).rejects.toMatchObject(REFUND_FAILED);
      expect(storedPayment().status).toBe(CONFIRMED);
      expect(storedSubscription()).toMatchObject({ tier: PRO, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });

    it('should not throw and log refund_not_revoked when the refund went through but the plan could not be taken away', async () => {
      seedPaid();
      const readBefore = storedSubscription();
      await world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: { stripeSubscriptionId: 'sub_newer' } });

      await expect(refundUnderGuarantee(world.prisma, stripe, { subscription: readBefore, paymentRow: storedPayment() }, logger)).resolves.toBeUndefined();
      expect(loggedEvents('error')).toContain(PLATFORM_BILLING_LOG_EVENTS.REFUND_NOT_REVOKED);
      expect(storedSubscription()).toMatchObject({ tier: PRO, stripeSubscriptionId: 'sub_newer' });
    });
  });
});
