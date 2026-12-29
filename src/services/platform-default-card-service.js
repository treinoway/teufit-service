/**
 * Platform Default Card Service
 *
 * Makes the card that paid a platform invoice the one Stripe charges next, so a renewal is not tried on a card that was declined,
 * and reads the card the next renewal will be charged on.
 */

import { fromUnix, idOf, invoicePaidAt, invoicePaymentIntentId } from '../billing/stripe-objects.js';
import { PLATFORM_BILLING_LOG_EVENTS, RENEWAL_CARD_STATUSES } from '../constants/platform-plan.js';
import { STRIPE_PAYMENT_METHOD_TYPES } from '../constants/stripe-billing.js';

const WITH_PAYMENT_METHOD = Object.freeze({ expand: ['payment_method'] });
const WITH_SUBSCRIPTION_DEFAULT_CARD = Object.freeze({ expand: ['default_payment_method'] });
const WITH_CUSTOMER_DEFAULT_CARD = Object.freeze({ expand: ['invoice_settings.default_payment_method'] });

// Reads the card that paid the invoice, or null when no card saved to the customer of the invoice paid it.
async function loadPayingCard(stripe, invoice) {
  const paymentIntentId = invoicePaymentIntentId(invoice);
  if (!paymentIntentId) return null;
  const { payment_method: card } = await stripe.paymentIntents.retrieve(paymentIntentId, WITH_PAYMENT_METHOD);
  const isSavedCard = STRIPE_PAYMENT_METHOD_TYPES.includes(card?.type) && Boolean(card.customer) && idOf(card.customer) === idOf(invoice.customer);
  return isSavedCard ? card : null;
}

// Whether the paying card should replace the current default: another card, not saved after the invoice was paid.
function shouldReplace(currentCard, payingCard, paidAt) {
  if (!currentCard) return true;
  return currentCard.id !== payingCard.id && fromUnix(currentCard.created) <= paidAt;
}

// Replaces the default card of the subscription, which outranks the one of the customer.
async function replaceSubscriptionCard(stripe, subscriptionId, payingCard, paidAt) {
  const subscription = await stripe.subscriptions.retrieve(subscriptionId, WITH_SUBSCRIPTION_DEFAULT_CARD);
  if (!shouldReplace(subscription.default_payment_method, payingCard, paidAt)) return;
  await stripe.subscriptions.update(subscriptionId, { default_payment_method: payingCard.id });
}

// Replaces the default card of the customer (a deleted customer is left alone).
async function replaceCustomerCard(stripe, customerId, payingCard, paidAt) {
  const customer = await stripe.customers.retrieve(customerId, WITH_CUSTOMER_DEFAULT_CARD);
  if (customer.deleted || !shouldReplace(customer.invoice_settings?.default_payment_method, payingCard, paidAt)) return;
  await stripe.customers.update(customerId, { invoice_settings: { default_payment_method: payingCard.id } });
}

/**
 * Makes the card that paid the invoice the default one, unless the trainer saved a newer card after paying.
 * @param {object} stripe - Stripe client
 * @param {{ invoice: object, stripeSubscription: object, trainerId: string }} payment - the paid invoice (payments expanded) and its subscription
 * @param {object} logger
 * @returns {Promise<void>} never throws: a failure is logged so the default card is changed in the Stripe Dashboard by hand
 */
export async function adoptPayingCardQuietly(stripe, { invoice, stripeSubscription, trainerId }, logger) {
  try {
    const payingCard = await loadPayingCard(stripe, invoice);
    if (!payingCard) return;
    const paidAt = invoicePaidAt(invoice, new Date());
    if (stripeSubscription.default_payment_method) await replaceSubscriptionCard(stripe, stripeSubscription.id, payingCard, paidAt);
    else await replaceCustomerCard(stripe, idOf(invoice.customer), payingCard, paidAt);
  } catch (err) {
    logger.error(
      { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.DEFAULT_CARD_NOT_UPDATED, trainerId, invoiceId: invoice.id },
      '[platform-billing] the card that paid the invoice did not become the default; check the default card in the Stripe Dashboard',
    );
  }
}

// Reads the default card Stripe charges: the one of the subscription, else the one of the customer, or null.
async function loadDefaultCard(stripe, stripeSubscription) {
  if (stripeSubscription.default_payment_method) {
    const subscription = await stripe.subscriptions.retrieve(stripeSubscription.id, WITH_SUBSCRIPTION_DEFAULT_CARD);
    if (subscription.default_payment_method) return subscription.default_payment_method.card ?? null;
  }
  const customer = await stripe.customers.retrieve(idOf(stripeSubscription.customer), WITH_CUSTOMER_DEFAULT_CARD);
  return customer.invoice_settings?.default_payment_method?.card ?? null;
}

// Whether the card is over by the given instant: it is good through the last day (UTC) of its month.
function isExpiredBy(card, instant) {
  const firstInstantAfterExpiry = Date.UTC(card.exp_year, card.exp_month, 1);
  return instant.getTime() >= firstInstantAfterExpiry;
}

/**
 * Reads the default card of the next charge and whether it will still be good by then.
 * @param {object} stripe - Stripe client
 * @param {{ stripeSubscription: object, trainerId: string, nextChargeAt: Date }} renewal
 * @param {object} logger
 * @returns {Promise<{ cardStatus: string, card: { brand: string, last4: string } | null }>} never throws: a failed read is logged and answered as UNKNOWN
 */
export async function readRenewalCard(stripe, { stripeSubscription, trainerId, nextChargeAt }, logger) {
  try {
    const card = await loadDefaultCard(stripe, stripeSubscription);
    if (!card) return { cardStatus: RENEWAL_CARD_STATUSES.MISSING, card: null };
    const cardStatus = isExpiredBy(card, nextChargeAt) ? RENEWAL_CARD_STATUSES.EXPIRING : RENEWAL_CARD_STATUSES.OK;
    return { cardStatus, card: { brand: card.brand, last4: card.last4 } };
  } catch (err) {
    logger.warn(
      { errorType: err?.type ?? null, event: PLATFORM_BILLING_LOG_EVENTS.RENEWAL_CARD_NOT_READ, trainerId, stripeSubscriptionId: stripeSubscription.id },
      '[platform-billing] could not read the card of the next renewal',
    );
    return { cardStatus: RENEWAL_CARD_STATUSES.UNKNOWN, card: null };
  }
}
