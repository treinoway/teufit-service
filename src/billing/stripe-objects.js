import { STRIPE_INVOICE_PAYMENT_STATUSES, STRIPE_PAYMENT_TYPES } from '../constants/stripe-billing.js';
import { readPriceTerms } from './stripe-prices.js';

const MS_PER_SECOND = 1000;
const CENTS_PER_UNIT = 100;

// Expand params that make Stripe include the payments of an invoice (an includable field: absent unless expanded).
export const WITH_INVOICE_PAYMENTS = Object.freeze({ expand: ['payments'] });
// Expand params that include the latest invoice of a subscription with its payments.
export const WITH_LATEST_INVOICE_PAYMENTS = Object.freeze({ expand: ['latest_invoice.payments'] });

// Id of an expandable Stripe field, whether it came as an id or as the expanded object.
export function idOf(expandable) {
  if (!expandable) return null;
  return typeof expandable === 'string' ? expandable : expandable.id ?? null;
}

// Converts Stripe Unix seconds to a Date (null stays null).
export function fromUnix(seconds) {
  return seconds === null || seconds === undefined ? null : new Date(seconds * MS_PER_SECOND);
}

// Converts a Date to whole Stripe Unix seconds.
export function toUnix(date) {
  return Math.floor(date.getTime() / MS_PER_SECOND);
}

// Converts Stripe cents to BRL.
export function fromCents(cents) {
  return Number(cents ?? 0) / CENTS_PER_UNIT;
}

// The single item of a Teufit subscription (one price per subscription).
export function subscriptionItemOf(subscription) {
  return subscription?.items?.data?.[0] ?? null;
}

/**
 * Reads what a Stripe subscription bills today: tier, cycle, founder flag, price and the current period of its item.
 * @param {object} subscription - Stripe subscription
 * @returns {{ tier: string, cycle: string, founder: boolean, amount: number, periodStart: Date | null, periodEnd: Date | null } | null}
 *   null when its price is not one of the catalog
 */
export function readSubscriptionTerms(subscription) {
  const item = subscriptionItemOf(subscription);
  const terms = readPriceTerms(item?.price);
  if (!terms) return null;
  return { ...terms, periodStart: fromUnix(item.current_period_start), periodEnd: fromUnix(item.current_period_end) };
}

// Id of the subscription an invoice bills, or null for an invoice outside any subscription.
export function invoiceSubscriptionId(invoice) {
  return idOf(invoice?.parent?.subscription_details?.subscription);
}

// Id of the trainer in the metadata of the subscription an invoice bills, or null when it has none.
export function invoiceTrainerId(invoice) {
  return invoice?.parent?.subscription_details?.metadata?.trainerId ?? null;
}

// Whether an InvoicePayment entry is the payment intent that paid the invoice (an invoice can hold canceled or open attempts too).
function isPaidIntentEntry(entry) {
  return entry?.status === STRIPE_INVOICE_PAYMENT_STATUSES.PAID && entry?.payment?.type === STRIPE_PAYMENT_TYPES.PAYMENT_INTENT;
}

// Id of the payment intent that paid an invoice (its paid InvoicePayment, the intent as an id or expanded), or null.
export function invoicePaymentIntentId(invoice) {
  const payment = (invoice?.payments?.data ?? []).find(isPaidIntentEntry);
  return idOf(payment?.payment?.payment_intent);
}

// Start of the period the invoice bills: its first line, or its creation when it has none.
export function invoicePeriodStart(invoice) {
  const line = invoice?.lines?.data?.[0];
  return fromUnix(line?.period?.start ?? invoice?.created);
}

// When the invoice was paid: its paid transition, or now when Stripe does not say.
export function invoicePaidAt(invoice, now) {
  return fromUnix(invoice?.status_transitions?.paid_at) ?? now;
}
