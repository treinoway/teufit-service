import { vi } from 'vitest';
import Stripe from 'stripe';
import config from '../../config/index.js';
import { seedTrainer } from './platform-billing-fixtures.js';

export const STRIPE_SECRET_KEY = 'sk_test_unit_secret_key_never_logged';
export const STRIPE_WEBHOOK_SECRET = 'whsec_unit_test_secret';
export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';
export const STRIPE_WEBHOOK_URL = '/webhooks/stripe';
export const PORTAL_URL_PATH = '/trainer/platform-plan/portal';
export const CHECKOUT_RETURN_PATH = '/assinatura';
export const CHECKOUT_SUCCESS_QUERY = '/assinatura?checkout=success';
export const CHECKOUT_CANCEL_QUERY = '/assinatura?checkout=cancel';

export const STRIPE_EVENT_TYPES = Object.freeze({
  CHECKOUT_COMPLETED: 'checkout.session.completed',
  CHECKOUT_EXPIRED: 'checkout.session.expired',
  INVOICE_PAID: 'invoice.paid',
  INVOICE_PAYMENT_FAILED: 'invoice.payment_failed',
  SUBSCRIPTION_UPDATED: 'customer.subscription.updated',
  SUBSCRIPTION_DELETED: 'customer.subscription.deleted',
  CHARGE_REFUNDED: 'charge.refunded',
  REFUND_FAILED: 'refund.failed',
  DISPUTE_CREATED: 'charge.dispute.created',
});

export const STRIPE_BILLING_REASONS = Object.freeze({
  CREATE: 'subscription_create',
  CYCLE: 'subscription_cycle',
  UPDATE: 'subscription_update',
});

export const PRORATION = Object.freeze({
  ALWAYS_INVOICE: 'always_invoice',
  NONE: 'none',
});

export const PENDING_IF_INCOMPLETE = 'pending_if_incomplete';

const DEFAULT_PAYMENT_METHOD_FIELD = 'default_payment_method';
const CUSTOMER_DEFAULT_CARD_FIELD = 'invoice_settings.default_payment_method';
const PAYMENT_METHOD_FIELD = 'payment_method';
const SECONDS_PER_MS = 1000;
const STRIPE_INTERVALS = Object.freeze({ MONTHLY: 'month', YEARLY: 'year' });

// Every price the Stripe catalog holds: tier, cycle, founder flag and amount in cents.
export const CATALOG_PRICE_SPECS = Object.freeze([
  { tier: 'STARTER', cycle: 'MONTHLY', founder: false, unitAmount: 1990 },
  { tier: 'STARTER', cycle: 'YEARLY', founder: false, unitAmount: 19900 },
  { tier: 'PRO', cycle: 'MONTHLY', founder: false, unitAmount: 7990 },
  { tier: 'PRO', cycle: 'YEARLY', founder: false, unitAmount: 79900 },
  { tier: 'PRO', cycle: 'MONTHLY', founder: true, unitAmount: 4790 },
  { tier: 'PRO', cycle: 'YEARLY', founder: true, unitAmount: 47900 },
  { tier: 'DIAMOND', cycle: 'MONTHLY', founder: false, unitAmount: 14990 },
  { tier: 'DIAMOND', cycle: 'YEARLY', founder: false, unitAmount: 149900 },
  { tier: 'DIAMOND', cycle: 'MONTHLY', founder: true, unitAmount: 8990 },
  { tier: 'DIAMOND', cycle: 'YEARLY', founder: true, unitAmount: 89900 },
]);

const signer = new Stripe(STRIPE_SECRET_KEY);
let eventSequence = 0;

// Converts an instant to the Unix seconds Stripe uses for timestamps.
export function toUnix(date) {
  return Math.floor(date.getTime() / SECONDS_PER_MS);
}

// Lookup key of a catalog price as the fixtures name it: teufit_<tier>_<cycle>[_founder].
export function lookupKeyOf(tier, cycle, founder = false) {
  return `teufit_${tier.toLowerCase()}_${cycle.toLowerCase()}${founder ? '_founder' : ''}`;
}

// Id of the fake Stripe price behind a lookup key.
export function priceIdOf(tier, cycle, founder = false) {
  return `price_${lookupKeyOf(tier, cycle, founder)}`;
}

// Id of the single item of a fake subscription.
export function subscriptionItemIdOf(subscriptionId) {
  return `si_${subscriptionId}`;
}

// Hosted page of a fake invoice.
export function hostedInvoiceUrlOf(invoiceId) {
  return `https://invoice.stripe.com/i/${invoiceId}`;
}

// Hosted page of a fake Checkout Session.
export function checkoutUrlOf(sessionId) {
  return `https://checkout.stripe.com/c/pay/${sessionId}`;
}

// Hosted page of a fake Billing Portal session.
export function portalUrlOf(sessionId) {
  return `https://billing.stripe.com/p/session/${sessionId}`;
}

// Builds the Stripe price object of a catalog entry.
export function stripePrice(tier, cycle, founder = false) {
  const spec = CATALOG_PRICE_SPECS.find((entry) => entry.tier === tier && entry.cycle === cycle && entry.founder === founder);
  if (!spec) throw new Error(`stripe fixtures: no catalog price for ${tier} ${cycle} founder=${founder}`);
  return {
    id: priceIdOf(tier, cycle, founder),
    object: 'price',
    active: true,
    currency: 'brl',
    lookup_key: lookupKeyOf(tier, cycle, founder),
    unit_amount: spec.unitAmount,
    recurring: { interval: STRIPE_INTERVALS[cycle], interval_count: 1 },
    product: `prod_teufit_${tier.toLowerCase()}`,
    metadata: { tier, cycle, founder: String(founder) },
  };
}

// Builds a Stripe subscription (API 2025+ shape: the period lives on the item).
export function stripeSubscription({
  id,
  customer,
  tier,
  cycle = 'MONTHLY',
  founder = false,
  status = 'active',
  periodStart,
  periodEnd,
  cancelAtPeriodEnd = false,
  trialEnd = null,
  trainerId = null,
  pendingUpdate = null,
  latestInvoice = null,
  defaultPaymentMethod = null,
}) {
  return {
    id,
    object: 'subscription',
    customer,
    status,
    cancel_at_period_end: cancelAtPeriodEnd,
    trial_end: trialEnd ? toUnix(trialEnd) : null,
    metadata: trainerId ? { trainerId } : {},
    pending_update: pendingUpdate,
    latest_invoice: latestInvoice,
    default_payment_method: defaultPaymentMethod,
    items: {
      object: 'list',
      data: [
        {
          id: subscriptionItemIdOf(id),
          object: 'subscription_item',
          quantity: 1,
          price: stripePrice(tier, cycle, founder),
          current_period_start: toUnix(periodStart),
          current_period_end: toUnix(periodEnd),
        },
      ],
    },
  };
}

// Builds a Stripe invoice of a subscription (API 2025+ shape: parent.subscription_details and payments).
export function stripeInvoice({
  id,
  subscription,
  customer,
  tier,
  cycle = 'MONTHLY',
  founder = false,
  amount,
  status = 'paid',
  billingReason = STRIPE_BILLING_REASONS.CYCLE,
  paymentIntent = null,
  periodStart,
  periodEnd,
  paidAt = null,
  trainerId = null,
}) {
  const subscriptionItem = subscriptionItemIdOf(subscription);
  return {
    id,
    object: 'invoice',
    customer,
    status,
    billing_reason: billingReason,
    currency: 'brl',
    amount_due: amount,
    amount_paid: status === 'paid' ? amount : 0,
    amount_remaining: status === 'paid' ? 0 : amount,
    total: amount,
    hosted_invoice_url: hostedInvoiceUrlOf(id),
    created: toUnix(periodStart),
    status_transitions: { paid_at: paidAt ? toUnix(paidAt) : null },
    parent: { type: 'subscription_details', subscription_details: { subscription, metadata: trainerId ? { trainerId } : {} } },
    lines: {
      object: 'list',
      data: [
        {
          id: `il_${id}`,
          object: 'line_item',
          amount,
          period: { start: toUnix(periodStart), end: toUnix(periodEnd) },
          pricing: { type: 'price_details', price_details: { price: priceIdOf(tier, cycle, founder), product: `prod_teufit_${tier.toLowerCase()}` } },
          parent: {
            type: 'subscription_item_details',
            subscription_item_details: { subscription, subscription_item: subscriptionItem, proration: billingReason === STRIPE_BILLING_REASONS.UPDATE },
          },
        },
      ],
    },
    payments: {
      object: 'list',
      data: paymentIntent ? [{ object: 'invoice_payment', status: 'paid', payment: { type: 'payment_intent', payment_intent: paymentIntent } }] : [],
    },
  };
}

// Card details of a fake payment method unless told otherwise.
export const DEFAULT_CARD_DETAILS = Object.freeze({ brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2027 });

// Builds a saved Stripe payment method (a card unless told otherwise); a null customer means it was not saved.
export function stripePaymentMethod({ id, customer, created, type = 'card', card = {} }) {
  const method = { id, object: 'payment_method', type, created: toUnix(created), customer };
  return type === 'card' ? { ...method, card: { ...DEFAULT_CARD_DETAILS, ...card } } : method;
}

// Builds a Stripe charge of a payment intent.
export function stripeCharge({ id, paymentIntent, amount, amountRefunded = 0, refunded = false, customer = null }) {
  return {
    id,
    object: 'charge',
    customer,
    payment_intent: paymentIntent,
    amount,
    amount_refunded: amountRefunded,
    refunded,
    status: 'succeeded',
    currency: 'brl',
  };
}

// Builds a Stripe refund of a charge; a failed one carries the reason the bank gave.
export function stripeRefund({ id, charge, paymentIntent, amount, status = 'succeeded', failureReason = null }) {
  return { id, object: 'refund', charge, payment_intent: paymentIntent, amount, status, failure_reason: failureReason, currency: 'brl' };
}

// Builds a Stripe dispute of a charge.
export function stripeDispute({ id, charge, paymentIntent, amount }) {
  return { id, object: 'dispute', charge, payment_intent: paymentIntent, amount, status: 'needs_response', currency: 'brl' };
}

// Builds a Checkout Session in subscription mode as Stripe sends it in checkout.session.* events.
export function stripeCheckoutSession({ id, subscription = null, customer, trainerId, status = 'complete', paymentStatus = 'paid', invoice = null }) {
  return {
    id,
    object: 'checkout.session',
    mode: 'subscription',
    status,
    payment_status: paymentStatus,
    customer,
    subscription,
    invoice,
    client_reference_id: trainerId,
    metadata: { trainerId },
    url: status === 'open' ? checkoutUrlOf(id) : null,
  };
}

// Builds a Stripe event envelope around an object; each call gets a new event id unless one is given.
export function stripeEvent(type, object, { id, created = new Date() } = {}) {
  eventSequence += 1;
  return {
    id: id ?? `evt_fixture_${eventSequence}`,
    object: 'event',
    type,
    created: toUnix(created),
    livemode: false,
    pending_webhooks: 1,
    data: { object },
  };
}

// Serialises an event and signs it with the webhook secret, as Stripe would deliver it.
export function signedWebhook(event, { secret = STRIPE_WEBHOOK_SECRET, indent = 0 } = {}) {
  const payload = indent ? JSON.stringify(event, null, indent) : JSON.stringify(event);
  const signature = signer.webhooks.generateTestHeaderString({ payload, secret });
  return {
    payload,
    headers: { 'content-type': 'application/json', [STRIPE_SIGNATURE_HEADER]: signature },
  };
}

// Builds the error the Stripe SDK throws when the API fails.
export function stripeApiError(message = 'Stripe is unavailable') {
  return new Stripe.errors.StripeAPIError({ message, type: 'api_error' });
}

// Builds the error the Stripe SDK throws for an object it does not know.
export function stripeMissingError(id) {
  return new Stripe.errors.StripeInvalidRequestError({ message: `No such object: '${id}'`, type: 'invalid_request_error', code: 'resource_missing' });
}

// Reads an object out of a fake Stripe table, failing like the API when it is missing.
function requireObject(table, id) {
  const found = table.get(typeof id === 'string' ? id : id?.id);
  if (!found) throw stripeMissingError(id);
  return structuredClone(found);
}

// Whether the params of a Stripe call expand the given field.
function expandsField(params, field) {
  return Array.isArray(params?.expand) && params.expand.includes(field);
}

// Replaces a payment method id held by an object with the stored payment method when the call expands it.
function expandPaymentMethod(state, holder, key, isExpanded) {
  if (isExpanded && typeof holder?.[key] === 'string') holder[key] = requireObject(state.paymentMethods, holder[key]);
}

// Reads a fake customer, its default card as an id unless expanded.
function readCustomer(state, id, params) {
  const customer = requireObject(state.customers, id);
  expandPaymentMethod(state, customer.invoice_settings, DEFAULT_PAYMENT_METHOD_FIELD, expandsField(params, CUSTOMER_DEFAULT_CARD_FIELD));
  return customer;
}

// Reads a fake subscription, its own default card as an id unless expanded.
function readSubscription(state, id, params) {
  const subscription = requireObject(state.subscriptions, id);
  expandPaymentMethod(state, subscription, DEFAULT_PAYMENT_METHOD_FIELD, expandsField(params, DEFAULT_PAYMENT_METHOD_FIELD));
  return subscription;
}

// Reads a fake payment intent, its payment method as an id unless expanded.
function readPaymentIntent(state, id, params) {
  const intent = requireObject(state.paymentIntents, id);
  expandPaymentMethod(state, intent, PAYMENT_METHOD_FIELD, expandsField(params, PAYMENT_METHOD_FIELD));
  return intent;
}

// Merges an update into a fake customer, keeping the invoice settings the update does not name.
function updateCustomer(state, id, params) {
  const customer = requireObject(state.customers, id);
  const updated = { ...customer, ...params, invoice_settings: { ...customer.invoice_settings, ...params.invoice_settings } };
  state.customers.set(id, updated);
  return structuredClone(updated);
}

// Replaces the price of the items named in a subscription update.
function applyItemChanges(subscription, items, prices) {
  subscription.items.data = subscription.items.data.map((item) => {
    const change = items.find((candidate) => candidate.id === item.id);
    const price = change?.price ? prices.find((candidate) => candidate.id === change.price) : null;
    return price ? { ...item, price: structuredClone(price) } : item;
  });
}

// Next id of a fake object of the given prefix.
function nextId(state, prefix) {
  state.sequence += 1;
  return `${prefix}_fake_${state.sequence}`;
}

// Lists the fake prices that match the list filters Stripe supports here (lookup_keys, active, product).
function filterPrices(prices, params = {}) {
  return prices.filter(
    (price) =>
      (!params.lookup_keys || params.lookup_keys.includes(price.lookup_key)) &&
      (params.active === undefined || price.active === params.active) &&
      (!params.product || price.product === params.product),
  );
}

// Creates a price like Stripe: a taken lookup key is refused unless transfer_lookup_key moves it.
function createPrice(state, params) {
  const holder = params.lookup_key ? state.prices.find((price) => price.lookup_key === params.lookup_key) : null;
  if (holder && !params.transfer_lookup_key) {
    throw new Stripe.errors.StripeInvalidRequestError({ message: `lookup_key ${params.lookup_key} is taken`, type: 'invalid_request_error' });
  }
  if (holder) holder.lookup_key = null;
  const { transfer_lookup_key: _transfer, ...stored } = params;
  const price = { id: nextId(state, 'price'), object: 'price', active: true, metadata: {}, ...stored };
  state.prices.push(price);
  return structuredClone(price);
}

// Creates a product like Stripe: a custom id that already exists is refused.
function createProduct(state, params) {
  if (params.id && state.products.some((product) => product.id === params.id)) {
    throw new Stripe.errors.StripeInvalidRequestError({ message: `product ${params.id} exists`, type: 'invalid_request_error', code: 'resource_already_exists' });
  }
  const product = { object: 'product', active: true, metadata: {}, ...params, id: params.id ?? nextId(state, 'prod') };
  state.products.push(product);
  return structuredClone(product);
}

// Merges an update into the object of a fake list table.
function updateListed(list, id, params) {
  const found = list.find((entry) => entry.id === id);
  if (!found) throw stripeMissingError(id);
  Object.assign(found, params);
  return structuredClone(found);
}

// Lists the fake invoices that match the list filters Stripe supports here (subscription, status), up to the limit.
function filterInvoices(invoices, { subscription, status, limit } = {}) {
  return [...invoices.values()]
    .filter((invoice) => (!subscription || invoice.parent?.subscription_details?.subscription === subscription) && (!status || invoice.status === status))
    .slice(0, limit);
}

// Lists the fake refunds of a charge (every refund when no charge is given), up to the limit.
function filterRefunds(refunds, { charge, limit } = {}) {
  return [...refunds.values()].filter((refund) => !charge || refund.charge === charge).slice(0, limit);
}

// Voids an open fake invoice like Stripe; an invoice in any other status is refused.
function voidOpenInvoice(state, id) {
  const invoice = requireObject(state.invoices, id);
  if (invoice.status !== 'open') {
    throw new Stripe.errors.StripeInvalidRequestError({ message: `You can only void open invoices (${id} is ${invoice.status}).`, type: 'invalid_request_error' });
  }
  return updateListed([...state.invoices.values()], id, { status: 'void' });
}

// Clears the fake Stripe state and seeds the full price catalog unless told not to.
function resetState(state, { catalog }) {
  state.sequence = 0;
  state.customers = new Map();
  state.sessions = new Map();
  state.subscriptions = new Map();
  state.invoices = new Map();
  state.charges = new Map();
  state.refunds = new Map();
  state.paymentIntents = new Map();
  state.paymentMethods = new Map();
  state.previewAmountDue = 0;
  state.prices = catalog ? CATALOG_PRICE_SPECS.map((spec) => stripePrice(spec.tier, spec.cycle, spec.founder)) : [];
  state.products = [];
  state.portalConfigurations = [];
}

// Installs the default behaviour of every fake method (needed again before each test: the config resets mocks).
function installDefaults(fake, options) {
  const { state } = fake;
  resetState(state, options);
  fake.customers.create.mockImplementation(async (params) => {
    const customer = { id: nextId(state, 'cus'), object: 'customer', email: params?.email ?? null, metadata: params?.metadata ?? {}, invoice_settings: { default_payment_method: null } };
    state.customers.set(customer.id, customer);
    return structuredClone(customer);
  });
  fake.customers.retrieve.mockImplementation(async (id, params) => readCustomer(state, id, params));
  fake.customers.update.mockImplementation(async (id, params = {}) => updateCustomer(state, id, params));
  fake.paymentIntents.retrieve.mockImplementation(async (id, params) => readPaymentIntent(state, id, params));
  fake.checkout.sessions.create.mockImplementation(async (params) => {
    const id = nextId(state, 'cs');
    const session = { ...stripeCheckoutSession({ id, customer: params.customer, trainerId: params.client_reference_id, status: 'open', paymentStatus: 'unpaid' }), url: checkoutUrlOf(id) };
    state.sessions.set(id, session);
    return structuredClone(session);
  });
  fake.checkout.sessions.retrieve.mockImplementation(async (id) => requireObject(state.sessions, id));
  fake.checkout.sessions.expire.mockImplementation(async (id) => {
    const session = requireObject(state.sessions, id);
    const expired = { ...session, status: 'expired', url: null };
    state.sessions.set(id, expired);
    return structuredClone(expired);
  });
  fake.subscriptions.retrieve.mockImplementation(async (id, params) => readSubscription(state, id, params));
  fake.subscriptions.update.mockImplementation(async (id, params = {}) => {
    const subscription = requireObject(state.subscriptions, id);
    if (params.items) applyItemChanges(subscription, params.items, state.prices);
    if ('cancel_at_period_end' in params) subscription.cancel_at_period_end = params.cancel_at_period_end;
    if (DEFAULT_PAYMENT_METHOD_FIELD in params) subscription.default_payment_method = params.default_payment_method;
    state.subscriptions.set(id, subscription);
    return structuredClone(subscription);
  });
  fake.subscriptions.cancel.mockImplementation(async (id) => {
    const subscription = { ...requireObject(state.subscriptions, id), status: 'canceled' };
    state.subscriptions.set(id, subscription);
    return structuredClone(subscription);
  });
  fake.invoices.retrieve.mockImplementation(async (id) => requireObject(state.invoices, id));
  fake.invoices.list.mockImplementation(async (params) => ({ object: 'list', data: structuredClone(filterInvoices(state.invoices, params)), has_more: false }));
  fake.invoices.voidInvoice.mockImplementation(async (id) => voidOpenInvoice(state, id));
  fake.invoices.createPreview.mockImplementation(async () => ({
    object: 'invoice',
    amount_due: state.previewAmountDue,
    total: state.previewAmountDue,
    currency: 'brl',
    lines: { object: 'list', data: [] },
  }));
  fake.refunds.create.mockImplementation(async (params) => ({
    id: nextId(state, 're'),
    object: 'refund',
    status: 'succeeded',
    payment_intent: params?.payment_intent ?? null,
    charge: params?.charge ?? null,
  }));
  fake.refunds.retrieve.mockImplementation(async (id) => requireObject(state.refunds, id));
  fake.refunds.list.mockImplementation(async (params) => ({ object: 'list', data: structuredClone(filterRefunds(state.refunds, params)), has_more: false }));
  fake.charges.retrieve.mockImplementation(async (id) => requireObject(state.charges, id));
  fake.billingPortal.sessions.create.mockImplementation(async (params) => {
    const id = nextId(state, 'bps');
    return { id, object: 'billing_portal.session', customer: params.customer, return_url: params.return_url ?? null, url: portalUrlOf(id) };
  });
  fake.billingPortal.configurations.list.mockImplementation(async () => ({ object: 'list', data: structuredClone(state.portalConfigurations), has_more: false }));
  fake.billingPortal.configurations.create.mockImplementation(async (params) => {
    const configuration = { id: nextId(state, 'bpc'), object: 'billing_portal.configuration', is_default: state.portalConfigurations.length === 0, active: true, ...params };
    state.portalConfigurations.push(configuration);
    return structuredClone(configuration);
  });
  fake.billingPortal.configurations.update.mockImplementation(async (id, params) => updateListed(state.portalConfigurations, id, params));
  fake.prices.list.mockImplementation(async (params) => ({ object: 'list', data: structuredClone(filterPrices(state.prices, params)), has_more: false }));
  fake.prices.create.mockImplementation(async (params) => createPrice(state, params));
  fake.prices.update.mockImplementation(async (id, params) => updateListed(state.prices, id, params));
  fake.products.list.mockImplementation(async () => ({ object: 'list', data: structuredClone(state.products), has_more: false }));
  fake.products.create.mockImplementation(async (params) => createProduct(state, params));
  fake.products.update.mockImplementation(async (id, params) => updateListed(state.products, id, params));
}

/**
 * Builds a Stripe SDK stand-in: vi.fn at the SDK method paths over in-memory state (only payment methods are expanded; other expandable fields are ids), real webhooks.
 * @param {{ catalog?: boolean }} [options] - catalog false starts with no prices (for the catalog sync)
 * @returns {object} the fake client, with `state` and `reset()` (call reset in beforeEach: the vitest config resets every mock)
 */
export function createStripeFake({ catalog = true } = {}) {
  const fake = {
    customers: { create: vi.fn(), retrieve: vi.fn(), update: vi.fn() },
    paymentIntents: { retrieve: vi.fn() },
    checkout: { sessions: { create: vi.fn(), retrieve: vi.fn(), expire: vi.fn() } },
    subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn() },
    invoices: { retrieve: vi.fn(), list: vi.fn(), voidInvoice: vi.fn(), createPreview: vi.fn() },
    refunds: { create: vi.fn(), retrieve: vi.fn(), list: vi.fn() },
    charges: { retrieve: vi.fn() },
    billingPortal: {
      sessions: { create: vi.fn() },
      configurations: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
    },
    prices: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
    products: { list: vi.fn(), create: vi.fn(), update: vi.fn() },
    webhooks: signer.webhooks,
    state: {},
  };
  fake.reset = () => installDefaults(fake, { catalog });
  fake.reset();
  return fake;
}

const originalStripeConfig = config.stripe ? { ...config.stripe } : { secretKey: undefined, webhookSecret: undefined };

// Points config.stripe (read at call time) at the test keys, plus the given overrides.
export function useStripeConfig(overrides = {}) {
  config.stripe ??= {};
  Object.assign(config.stripe, { secretKey: STRIPE_SECRET_KEY, webhookSecret: STRIPE_WEBHOOK_SECRET, ...overrides });
}

// Puts config.stripe back to what the config module loaded.
export function restoreStripeConfig() {
  config.stripe ??= {};
  Object.assign(config.stripe, originalStripeConfig);
}

// Stripe ids of the fixtures of one trainer key.
export function stripeIdsOf(key) {
  return {
    customerId: `cus_teufit_${key}`,
    stripeSubscriptionId: `sub_teufit_${key}`,
    firstInvoiceId: `in_first_${key}`,
    firstPaymentIntentId: `pi_first_${key}`,
    firstChargeId: `ch_first_${key}`,
    checkoutSessionId: `cs_teufit_${key}`,
  };
}

// Amount in BRL of a catalog price.
export function amountOf(tier, cycle = 'MONTHLY', founder = false) {
  return stripePrice(tier, cycle, founder).unit_amount / 100;
}

/**
 * Seeds a trainer paying a Stripe subscription: row, first CONFIRMED payment, and the Stripe subscription, invoice and charge.
 * @param {object} world - the billing world
 * @param {object} fake - the Stripe fake
 * @param {object} spec - key, tier, cycle, founder, periodStart, periodEnd, paidAt, user (columns), subscription (row overrides), payment (row overrides)
 * @returns {object} trainer ids, Stripe ids and the subscription row id
 */
export function seedStripePaidTrainer(world, fake, spec) {
  const { key = 'a', tier = 'PRO', cycle = 'MONTHLY', founder = false, periodStart, periodEnd, paidAt = periodStart, user = {} } = spec;
  const ids = stripeIdsOf(key);
  const amount = amountOf(tier, cycle, founder);
  const trainer = seedTrainer(world, {
    key,
    user,
    subscription: {
      tier,
      status: 'ACTIVE',
      billingCycle: cycle,
      priceAmount: amount,
      founderPricing: founder,
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
      stripeCustomerId: ids.customerId,
      stripeSubscriptionId: ids.stripeSubscriptionId,
      ...spec.subscription,
    },
  });
  const subscriptionRowId = `platsub-${key}`;
  world.insert('platformSubscriptionPayment', {
    id: `payment-${key}-first`,
    subscriptionId: subscriptionRowId,
    stripeInvoiceId: ids.firstInvoiceId,
    stripePaymentIntentId: ids.firstPaymentIntentId,
    amount,
    billingType: 'CREDIT_CARD',
    status: 'CONFIRMED',
    dueDate: periodStart,
    paidAt,
    invoiceUrl: hostedInvoiceUrlOf(ids.firstInvoiceId),
    tier,
    billingCycle: cycle,
    isUpgrade: false,
    createdAt: paidAt,
    ...spec.payment,
  });
  const subscriptionSpec = { id: ids.stripeSubscriptionId, customer: ids.customerId, tier, cycle, founder, periodStart, periodEnd, trainerId: trainer.trainerId };
  fake.state.subscriptions.set(ids.stripeSubscriptionId, stripeSubscription(subscriptionSpec));
  fake.state.invoices.set(
    ids.firstInvoiceId,
    stripeInvoice({
      id: ids.firstInvoiceId,
      subscription: ids.stripeSubscriptionId,
      customer: ids.customerId,
      tier,
      cycle,
      founder,
      amount: Math.round(amount * 100),
      billingReason: STRIPE_BILLING_REASONS.CREATE,
      paymentIntent: ids.firstPaymentIntentId,
      periodStart,
      periodEnd,
      paidAt,
    }),
  );
  fake.state.charges.set(
    ids.firstChargeId,
    stripeCharge({ id: ids.firstChargeId, paymentIntent: ids.firstPaymentIntentId, amount: Math.round(amount * 100), customer: ids.customerId }),
  );
  return { ...trainer, ...ids, subscriptionRowId, amount };
}

/**
 * Seeds the cards of a paid invoice: the customer with its default card, and the intent that paid with another card.
 * @param {object} fake - the Stripe fake
 * @param {{ customerId: string, paymentIntentId: string, payingCard: object, defaultCard?: object | null }} spec - cards from stripePaymentMethod
 */
export function seedInvoiceCards(fake, { customerId, paymentIntentId, payingCard, defaultCard = null }) {
  for (const card of [payingCard, defaultCard]) if (card) fake.state.paymentMethods.set(card.id, card);
  fake.state.customers.set(customerId, { id: customerId, object: 'customer', metadata: {}, invoice_settings: { default_payment_method: defaultCard?.id ?? null } });
  fake.state.paymentIntents.set(paymentIntentId, { id: paymentIntentId, object: 'payment_intent', status: 'succeeded', customer: customerId, payment_method: payingCard?.id ?? null });
}

// Id of the default card a fake customer holds now.
export function defaultCardOf(fake, customerId) {
  return fake.state.customers.get(customerId)?.invoice_settings.default_payment_method ?? null;
}
