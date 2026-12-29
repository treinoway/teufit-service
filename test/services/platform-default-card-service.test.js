import { inspect } from 'node:util';
import { describe, it, expect, beforeEach } from 'vitest';

import { adoptPayingCardQuietly, readRenewalCard } from '../../src/services/platform-default-card-service.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createLogger } from '../helpers/platform-billing-fixtures.js';
import {
  createStripeFake,
  defaultCardOf,
  seedInvoiceCards,
  stripeApiError,
  stripeInvoice,
  stripePaymentMethod,
  stripeSubscription,
} from '../helpers/stripe-billing-fixtures.js';

const TRAINER_ID = 'trainer-card';
const CUSTOMER_ID = 'cus_card';
const OTHER_CUSTOMER_ID = 'cus_somebody_else';
const SUBSCRIPTION_ID = 'sub_card';
const INVOICE_ID = 'in_card';
const PAYMENT_INTENT_ID = 'pi_card';
const PAYING_CARD_ID = 'pm_paying';
const DEFAULT_CARD_ID = 'pm_default';
const PAID_AT = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_END = new Date('2027-01-20T15:00:00.000Z');
const BEFORE_PAID = new Date(PAID_AT.getTime() - 60 * 1000);
const JUST_AFTER_PAID = new Date(PAID_AT.getTime() + 1000);
const DEFAULT_CARD_NOT_UPDATED = 'platform_billing.default_card_not_updated';
const STRIPE_MESSAGE = 'Stripe detail that must stay out of the logs';

// Builds a card saved to the customer before the invoice was paid.
const card = (id, overrides = {}) => stripePaymentMethod({ id, customer: CUSTOMER_ID, created: BEFORE_PAID, ...overrides });
// Builds the paid invoice, with overrides.
const invoiceOf = (overrides = {}) => ({
  ...stripeInvoice({
    id: INVOICE_ID,
    subscription: SUBSCRIPTION_ID,
    customer: CUSTOMER_ID,
    tier: PLATFORM_PLAN_TIERS.PRO,
    amount: 7990,
    paymentIntent: PAYMENT_INTENT_ID,
    periodStart: PAID_AT,
    periodEnd: PERIOD_END,
    paidAt: PAID_AT,
  }),
  ...overrides,
});

describe('adoptPayingCardQuietly', () => {
  let stripe;
  let logger;

  const seed = ({ payingCard = card(PAYING_CARD_ID), defaultCard = null, subscriptionCard = null } = {}) => {
    seedInvoiceCards(stripe, { customerId: CUSTOMER_ID, paymentIntentId: PAYMENT_INTENT_ID, payingCard, defaultCard });
    if (subscriptionCard) stripe.state.paymentMethods.set(subscriptionCard.id, subscriptionCard);
    stripe.state.subscriptions.set(
      SUBSCRIPTION_ID,
      stripeSubscription({
        id: SUBSCRIPTION_ID,
        customer: CUSTOMER_ID,
        tier: PLATFORM_PLAN_TIERS.PRO,
        periodStart: PAID_AT,
        periodEnd: PERIOD_END,
        defaultPaymentMethod: subscriptionCard?.id ?? null,
      }),
    );
  };
  const adopt = (invoice = invoiceOf()) =>
    adoptPayingCardQuietly(stripe, { invoice, stripeSubscription: structuredClone(stripe.state.subscriptions.get(SUBSCRIPTION_ID)), trainerId: TRAINER_ID }, logger);
  const expectNoWrite = () => {
    expect(stripe.customers.update).not.toHaveBeenCalled();
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    stripe = createStripeFake();
    logger = createLogger();
  });

  describe('default card of the customer', () => {
    it.each([
      ['an older default card', card(DEFAULT_CARD_ID)],
      ['no default card', null],
      ['a default card saved in the very second the invoice was paid', card(DEFAULT_CARD_ID, { created: PAID_AT })],
    ])('should become the paying card when the customer has %s', async (_label, defaultCard) => {
      seed({ defaultCard });

      await adopt();

      expect(stripe.customers.update).toHaveBeenCalledExactlyOnceWith(CUSTOMER_ID, { invoice_settings: { default_payment_method: PAYING_CARD_ID } });
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('should become the paying card when the invoice carries its customer expanded', async () => {
      seed({ defaultCard: card(DEFAULT_CARD_ID) });

      await adopt(invoiceOf({ customer: { id: CUSTOMER_ID, object: 'customer' } }));

      expect(defaultCardOf(stripe, CUSTOMER_ID)).toBe(PAYING_CARD_ID);
    });

    it('should not be written when it already is the paying card', async () => {
      seed({ defaultCard: card(PAYING_CARD_ID) });

      await adopt();

      expectNoWrite();
    });

    it('should not be written when it was saved after the invoice was paid', async () => {
      seed({ defaultCard: card(DEFAULT_CARD_ID, { created: JUST_AFTER_PAID }) });

      await adopt();

      expectNoWrite();
    });

    it('should not be written when the customer was deleted', async () => {
      seed();
      stripe.state.customers.set(CUSTOMER_ID, { id: CUSTOMER_ID, object: 'customer', deleted: true });

      await adopt();

      expectNoWrite();
    });
  });

  describe('default card of the subscription (it outranks the one of the customer)', () => {
    it('should become the paying card, leaving the customer alone', async () => {
      seed({ subscriptionCard: card(DEFAULT_CARD_ID) });

      await adopt();

      expect(stripe.subscriptions.update).toHaveBeenCalledExactlyOnceWith(SUBSCRIPTION_ID, { default_payment_method: PAYING_CARD_ID });
      expect(stripe.customers.update).not.toHaveBeenCalled();
    });

    it('should not be written when it already is the paying card', async () => {
      seed({ subscriptionCard: card(PAYING_CARD_ID) });

      await adopt();

      expectNoWrite();
    });

    it('should not be written when it was saved after the invoice was paid', async () => {
      seed({ subscriptionCard: card(DEFAULT_CARD_ID, { created: JUST_AFTER_PAID }) });

      await adopt();

      expectNoWrite();
    });
  });

  describe('payment that names no reusable card', () => {
    it('should make no Stripe call when the invoice has no paid payment intent', async () => {
      seed();

      await adopt(invoiceOf({ payments: { object: 'list', data: [] } }));

      expect(stripe.paymentIntents.retrieve).not.toHaveBeenCalled();
      expect(stripe.customers.retrieve).not.toHaveBeenCalled();
      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
      expectNoWrite();
    });

    it.each([
      ['the intent has no payment method', null],
      ['the payment method is not a card', card(PAYING_CARD_ID, { type: 'link' })],
      ['the card was not saved to a customer', card(PAYING_CARD_ID, { customer: null })],
      ['the card belongs to another customer', card(PAYING_CARD_ID, { customer: OTHER_CUSTOMER_ID })],
    ])('should write nothing when %s', async (_label, payingCard) => {
      seed({ payingCard, defaultCard: card(DEFAULT_CARD_ID) });

      await adopt();

      expectNoWrite();
    });
  });

  describe('Stripe failure', () => {
    it.each([
      ['reading the payment intent', (client) => client.paymentIntents.retrieve, {}],
      ['reading the customer', (client) => client.customers.retrieve, {}],
      ['updating the customer', (client) => client.customers.update, {}],
      ['reading the subscription', (client) => client.subscriptions.retrieve, { subscriptionCard: card(DEFAULT_CARD_ID) }],
      ['updating the subscription', (client) => client.subscriptions.update, { subscriptionCard: card(DEFAULT_CARD_ID) }],
    ])('should only be logged, without the Stripe message, when %s fails', async (_label, methodOf, cards) => {
      const error = stripeApiError(STRIPE_MESSAGE);
      seed(cards);
      methodOf(stripe).mockRejectedValue(error);

      await expect(adopt()).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ event: DEFAULT_CARD_NOT_UPDATED, trainerId: TRAINER_ID, invoiceId: INVOICE_ID, errorType: error.type }),
        expect.any(String),
      );
      expect(inspect(logger.error.mock.calls, { depth: null })).not.toContain(STRIPE_MESSAGE);
    });
  });
});

describe('readRenewalCard', () => {
  const NEXT_CHARGE_AT = new Date('2027-01-31T12:00:00.000Z');
  const RENEWAL_CARD_NOT_READ = 'platform_billing.renewal_card_not_read';
  const EXPIRES_IN_CHARGE_MONTH = { exp_month: 1, exp_year: 2027 };
  let stripe;
  let logger;

  const seed = ({ customerCard = null, subscriptionCard = null } = {}) => {
    seedInvoiceCards(stripe, { customerId: CUSTOMER_ID, paymentIntentId: PAYMENT_INTENT_ID, payingCard: null, defaultCard: customerCard });
    if (subscriptionCard) stripe.state.paymentMethods.set(subscriptionCard.id, subscriptionCard);
    stripe.state.subscriptions.set(
      SUBSCRIPTION_ID,
      stripeSubscription({
        id: SUBSCRIPTION_ID,
        customer: CUSTOMER_ID,
        tier: PLATFORM_PLAN_TIERS.PRO,
        periodStart: PAID_AT,
        periodEnd: NEXT_CHARGE_AT,
        defaultPaymentMethod: subscriptionCard?.id ?? null,
      }),
    );
  };
  const read = (nextChargeAt = NEXT_CHARGE_AT) =>
    readRenewalCard(stripe, { stripeSubscription: structuredClone(stripe.state.subscriptions.get(SUBSCRIPTION_ID)), trainerId: TRAINER_ID, nextChargeAt }, logger);

  beforeEach(() => {
    stripe = createStripeFake();
    logger = createLogger();
  });

  it('should answer OK with the brand and last4 of the default card of the customer', async () => {
    seed({ customerCard: card(DEFAULT_CARD_ID) });

    expect(await read()).toEqual({ cardStatus: 'OK', card: { brand: 'visa', last4: '4242' } });
  });

  it('should prefer the default card of the subscription over the one of the customer', async () => {
    seed({ customerCard: card(DEFAULT_CARD_ID), subscriptionCard: card('pm_subscription', { card: { brand: 'mastercard', last4: '4444' } }) });

    expect(await read()).toEqual({ cardStatus: 'OK', card: { brand: 'mastercard', last4: '4444' } });
  });

  it('should answer MISSING with no card when neither has a default card', async () => {
    seed();

    expect(await read()).toEqual({ cardStatus: 'MISSING', card: null });
  });

  it.each([
    ['OK', 'charged on the last day of its last month', '2027-01-31T12:00:00.000Z', EXPIRES_IN_CHARGE_MONTH],
    ['EXPIRING', 'charged on the first day after its last month', '2027-02-01T12:00:00.000Z', EXPIRES_IN_CHARGE_MONTH],
    ['OK', 'expiring in December and charged that month', '2026-12-31T12:00:00.000Z', { exp_month: 12, exp_year: 2026 }],
    ['EXPIRING', 'expiring in December and charged in January', '2027-01-01T12:00:00.000Z', { exp_month: 12, exp_year: 2026 }],
    ['OK', 'expiring in an earlier month of a later year', '2027-12-15T12:00:00.000Z', { exp_month: 1, exp_year: 2028 }],
  ])('should answer %s for a card %s', async (cardStatus, _label, nextChargeAt, expiry) => {
    seed({ customerCard: card(DEFAULT_CARD_ID, { card: expiry }) });

    expect(await read(new Date(nextChargeAt))).toEqual({ cardStatus, card: { brand: 'visa', last4: '4242' } });
  });

  describe('when Stripe fails', () => {
    beforeEach(() => {
      seed({ customerCard: card(DEFAULT_CARD_ID) });
      stripe.customers.retrieve.mockRejectedValue(stripeApiError(STRIPE_MESSAGE));
    });

    it('should answer UNKNOWN with no card', async () => {
      expect(await read()).toEqual({ cardStatus: 'UNKNOWN', card: null });
    });

    it('should log the failure with the trainer and without the Stripe message', async () => {
      await read();
      const logged = [...logger.warn.mock.calls, ...logger.error.mock.calls];

      expect(logged).toEqual([[expect.objectContaining({ event: RENEWAL_CARD_NOT_READ, trainerId: TRAINER_ID }), expect.any(String)]]);
      expect(inspect(logged, { depth: null })).not.toContain(STRIPE_MESSAGE);
    });
  });
});
