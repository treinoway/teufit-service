import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { reactivatePlan } from '../../src/services/platform-reactivate-service.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, createLogger, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  amountOf,
  createStripeFake,
  defaultCardOf,
  seedInvoiceCards,
  seedStripePaidTrainer,
  stripeApiError,
  stripePaymentMethod,
  stripePrice,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { NO_PAID_SUBSCRIPTION, CHANGE_NOT_ALLOWED, CHECKOUT_CONFLICT } = PLATFORM_PLAN_ERRORS;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const WITH_PAYMENTS = { expand: ['latest_invoice.payments'] };
const DEFAULT_CARD_ID = 'pm_default';
const PAYING_CARD_ID = 'pm_paying';
const CANCEL_ROLLBACK_FAILED = 'platform_billing.cancel_rollback_failed';
const REACTIVATED = Object.freeze({
  cancelAtPeriodEnd: false,
  nextChargeAt: PERIOD_END.toISOString(),
  nextChargeAmount: amountOf(PRO),
  cardStatus: 'OK',
  card: { brand: 'visa', last4: '4242' },
});

// Shape of the AppError thrown for a PLATFORM_PLAN_ERRORS definition.
const errorOf = ({ code, messageCode, status }) => expect.objectContaining({ error: code, messageCode, httpStatus: status });

describe('reactivatePlan', () => {
  let world;
  let stripe;
  let logger;
  let paid;

  const reactivate = (trainerId = paid.trainerId) => reactivatePlan(world.prisma, stripe, trainerId, logger, NOW);
  const storedRow = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const updateRow = (data) => world.prisma.platformSubscription.update({ where: { trainerId: paid.trainerId }, data });
  const atStripe = () => stripe.state.subscriptions.get(paid.stripeSubscriptionId);
  const customerCard = (id, overrides = {}) => stripePaymentMethod({ id, customer: paid.customerId, created: PERIOD_START, ...overrides });
  const seedCards = ({ payingCard, defaultCard }) => seedInvoiceCards(stripe, { customerId: paid.customerId, paymentIntentId: paid.firstPaymentIntentId, payingCard, defaultCard });
  const changeRowDuring = (method, data) => {
    const original = stripe.subscriptions[method].getMockImplementation();
    stripe.subscriptions[method].mockImplementationOnce(async (...args) => {
      const answer = await original(...args);
      await updateRow(data);
      return answer;
    });
  };

  beforeEach(() => {
    enableBilling();
    world = createBillingWorld();
    stripe = useIncludablePayments(createStripeFake());
    logger = createLogger();
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, subscription: { cancelAtPeriodEnd: true } });
    Object.assign(atStripe(), { cancel_at_period_end: true, latest_invoice: paid.firstInvoiceId });
    const card = customerCard(DEFAULT_CARD_ID);
    seedCards({ payingCard: card, defaultCard: card });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('a cancelled plan still running', () => {
    it('should take cancel_at_period_end back at Stripe, expanding the latest invoice payments', async () => {
      await reactivate();

      expect(stripe.subscriptions.update).toHaveBeenCalledExactlyOnceWith(paid.stripeSubscriptionId, { cancel_at_period_end: false, ...WITH_PAYMENTS });
    });

    it('should mark the row as not cancelled', async () => {
      await reactivate();

      expect(storedRow()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: false });
    });

    it('should answer the next charge and the card', async () => {
      expect(await reactivate()).toEqual(REACTIVATED);
    });

    it('should accept a subscription Stripe answers as trialing', async () => {
      atStripe().status = 'trialing';

      expect(await reactivate()).toEqual(REACTIVATED);
    });

    it('should succeed without rolling back when the webhook synced the row first', async () => {
      changeRowDuring('update', { cancelAtPeriodEnd: false });

      expect(await reactivate()).toEqual(REACTIVATED);
      expect(atStripe().cancel_at_period_end).toBe(false);
    });

    it('should keep a scheduled downgrade and answer its lower price', async () => {
      await updateRow({ pendingTier: STARTER });
      atStripe().items.data[0].price = stripePrice(STARTER, 'MONTHLY');

      const answer = await reactivate();

      expect(answer.nextChargeAmount).toBe(amountOf(STARTER));
      expect(storedRow()).toMatchObject({ tier: PRO, pendingTier: STARTER });
    });

    it('should fall back to the period end and price of the row when the Stripe price is not in the catalog', async () => {
      const rowTerms = { currentPeriodEnd: new Date(PERIOD_END.getTime() + DAY_MS), priceAmount: 47.9 };
      await updateRow(rowTerms);
      Object.assign(atStripe().items.data[0].price, { metadata: {}, lookup_key: null });

      expect(await reactivate()).toMatchObject({ nextChargeAt: rowTerms.currentPeriodEnd.toISOString(), nextChargeAmount: rowTerms.priceAmount });
    });
  });

  describe('a plan that is not cancelled', () => {
    beforeEach(async () => {
      await updateRow({ cancelAtPeriodEnd: false });
      atStripe().cancel_at_period_end = false;
    });

    it('should answer the same shape', async () => {
      expect(await reactivate()).toEqual(REACTIVATED);
    });

    it('should read the subscription instead of updating it', async () => {
      await reactivate();

      expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith(paid.stripeSubscriptionId, WITH_PAYMENTS);
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('should take back a cancellation Stripe still holds when the row was out of step', async () => {
      atStripe().cancel_at_period_end = true;

      expect(await reactivate()).toEqual(REACTIVATED);
      expect(stripe.subscriptions.update).toHaveBeenCalledExactlyOnceWith(paid.stripeSubscriptionId, { cancel_at_period_end: false, ...WITH_PAYMENTS });
      expect(atStripe().cancel_at_period_end).toBe(false);
    });

    it('should not schedule a cancellation nobody asked for when the row moves meanwhile', async () => {
      changeRowDuring('retrieve', { tier: DIAMOND });

      await expect(reactivate()).rejects.toEqual(errorOf(CHECKOUT_CONFLICT));
      expect(atStripe().cancel_at_period_end).toBe(false);
    });

    it('should throw 502 when Stripe cannot be read', async () => {
      stripe.subscriptions.retrieve.mockRejectedValue(stripeApiError());

      await expect(reactivate()).rejects.toMatchObject({ httpStatus: 502, messageCode: 'platformPlan.checkoutFailed' });
    });
  });

  describe('refusals before any Stripe write', () => {
    it('should throw 404 without a subscription row', async () => {
      const trainer = seedTrainer(world, { key: 'norow', subscription: null });

      await expect(reactivate(trainer.trainerId)).rejects.toMatchObject({ httpStatus: 404, error: 'SUBSCRIPTION_NOT_FOUND' });
    });

    it.each([
      ['NO_PAID_SUBSCRIPTION', 'a FREE row', { tier: FREE, stripeSubscriptionId: null }, NO_PAID_SUBSCRIPTION],
      ['NO_PAID_SUBSCRIPTION', 'a row billed through Asaas', { stripeSubscriptionId: null, asaasSubscriptionId: 'sub_asaas' }, NO_PAID_SUBSCRIPTION],
      ['CHANGE_NOT_ALLOWED', 'a PAST_DUE row', { status: PAST_DUE }, CHANGE_NOT_ALLOWED],
      ['CHANGE_NOT_ALLOWED', 'a row without a period end', { currentPeriodEnd: null }, CHANGE_NOT_ALLOWED],
      ['CHANGE_NOT_ALLOWED', 'a period that ends right now', { currentPeriodEnd: NOW }, CHANGE_NOT_ALLOWED],
      ['CHANGE_NOT_ALLOWED', 'a period already over', { currentPeriodEnd: new Date(NOW.getTime() - 1) }, CHANGE_NOT_ALLOWED],
    ])('should throw 409 %s for %s', async (_code, _label, data, definition) => {
      await updateRow(data);

      await expect(reactivate()).rejects.toEqual(errorOf(definition));
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe('when Stripe or the row disagree', () => {
    it('should throw 502 and leave the row cancelled when Stripe refuses the update', async () => {
      stripe.subscriptions.update.mockRejectedValue(stripeApiError());

      await expect(reactivate()).rejects.toMatchObject({ httpStatus: 502, messageCode: 'platformPlan.checkoutFailed' });
      expect(storedRow().cancelAtPeriodEnd).toBe(true);
    });

    it.each(['canceled', 'past_due', 'unpaid'])('should throw the plan changed 409 and leave the row alone when Stripe answers %s', async (status) => {
      atStripe().status = status;

      await expect(reactivate()).rejects.toEqual(errorOf(CHECKOUT_CONFLICT));
      expect(storedRow().cancelAtPeriodEnd).toBe(true);
    });

    it.each([
      ['tier', { tier: DIAMOND }],
      ['subscription', { stripeSubscriptionId: 'sub_other' }],
    ])('should throw the plan changed 409 and cancel again at Stripe when the %s of the row moved', async (_label, data) => {
      changeRowDuring('update', data);

      await expect(reactivate()).rejects.toEqual(errorOf(CHECKOUT_CONFLICT));
      expect(atStripe().cancel_at_period_end).toBe(true);
      expect(storedRow()).toMatchObject({ ...data, cancelAtPeriodEnd: true });
    });

    it('should log a failed rollback and still throw the plan changed 409', async () => {
      changeRowDuring('update', { tier: DIAMOND });
      const applyUpdate = stripe.subscriptions.update.getMockImplementation();
      stripe.subscriptions.update.mockImplementation(async (id, params) => {
        if (params.cancel_at_period_end) throw stripeApiError();
        return applyUpdate(id, params);
      });

      await expect(reactivate()).rejects.toEqual(errorOf(CHECKOUT_CONFLICT));
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: CANCEL_ROLLBACK_FAILED, trainerId: paid.trainerId, stripeSubscriptionId: paid.stripeSubscriptionId }),
        expect.any(String),
      );
    });
  });

  describe('card of the renewal', () => {
    const PAYING_CARD_DETAILS = { brand: 'mastercard', last4: '4444' };
    const seedOtherPayingCard = () =>
      seedCards({ payingCard: customerCard(PAYING_CARD_ID, { card: PAYING_CARD_DETAILS }), defaultCard: customerCard(DEFAULT_CARD_ID) });

    it('should make the card that paid the latest invoice the default and answer it', async () => {
      seedOtherPayingCard();

      const answer = await reactivate();

      expect(defaultCardOf(stripe, paid.customerId)).toBe(PAYING_CARD_ID);
      expect(answer).toMatchObject({ cardStatus: 'OK', card: PAYING_CARD_DETAILS });
    });

    it('should answer the paying card when it replaces the default card of the subscription', async () => {
      seedOtherPayingCard();
      atStripe().default_payment_method = DEFAULT_CARD_ID;

      const answer = await reactivate();

      expect(atStripe().default_payment_method).toBe(PAYING_CARD_ID);
      expect(answer.card).toEqual(PAYING_CARD_DETAILS);
    });

    it('should keep the default card when the latest invoice is not paid', async () => {
      seedOtherPayingCard();
      stripe.state.invoices.get(paid.firstInvoiceId).status = 'open';

      const answer = await reactivate();

      expect(defaultCardOf(stripe, paid.customerId)).toBe(DEFAULT_CARD_ID);
      expect(answer.card).toEqual(REACTIVATED.card);
    });

    it('should answer without a latest invoice', async () => {
      atStripe().latest_invoice = null;

      expect(await reactivate()).toEqual(REACTIVATED);
    });

    it('should answer EXPIRING for a card that is over before the next charge', async () => {
      const card = customerCard(DEFAULT_CARD_ID, { card: { exp_month: 12, exp_year: 2026 } });
      seedCards({ payingCard: card, defaultCard: card });

      expect((await reactivate()).cardStatus).toBe('EXPIRING');
    });

    it('should still reactivate, answering UNKNOWN, when the card cannot be read', async () => {
      stripe.customers.retrieve.mockRejectedValue(stripeApiError());

      expect(await reactivate()).toEqual({ ...REACTIVATED, cardStatus: 'UNKNOWN', card: null });
      expect(storedRow().cancelAtPeriodEnd).toBe(false);
    });
  });
});
