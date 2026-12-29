/**
 * Platform Default Card Service
 *
 * Makes the card that paid a platform invoice the one Stripe charges next, so a renewal is not tried on a card that was declined.
 */

import { fromUnix, idOf, invoicePaidAt, invoicePaymentIntentId } from '../billing/stripe-objects.js';
import { PLATFORM_BILLING_LOG_EVENTS } from '../constants/platform-plan.js';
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
