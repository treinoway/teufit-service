import { vi } from 'vitest';
import Stripe from 'stripe';
import { stripeMissingError } from './stripe-billing-fixtures.js';

const PAYMENTS_FIELD = 'payments';
const LATEST_INVOICE_FIELD = 'latest_invoice';
const LATEST_INVOICE_PAYMENTS_FIELD = 'latest_invoice.payments';
const OPEN_INVOICE_STATUS = 'open';
const VOID_INVOICE_STATUS = 'void';
const RESOURCE_MISSING = 'resource_missing';
const RESYNCED_SUFFIX = 'resynced';
const WRITE_OPERATIONS = Object.freeze(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany']);
export const ROOT_SCOPE = 'root';

// Whether the params of a Stripe call expand the given field.
function expands(params, field) {
  return Array.isArray(params?.expand) && params.expand.includes(field);
}

// Reads a fake invoice the way the API answers it: `payments` is includable, so it is only there when expanded.
function readInvoice(state, id, withPayments) {
  const stored = state.invoices.get(typeof id === 'string' ? id : id?.id);
  if (!stored) throw stripeMissingError(id);
  const invoice = structuredClone(stored);
  if (!withPayments) delete invoice.payments;
  return invoice;
}

// Replaces the latest invoice id of a subscription with the invoice object when the call expands it (payments only when expanded too).
function expandLatestInvoice(state, subscription, params) {
  if (typeof subscription?.latest_invoice !== 'string') return subscription;
  const withPayments = expands(params, LATEST_INVOICE_PAYMENTS_FIELD);
  if (!withPayments && !expands(params, LATEST_INVOICE_FIELD)) return subscription;
  return { ...subscription, latest_invoice: readInvoice(state, subscription.latest_invoice, withPayments) };
}

// Voids an open fake invoice like Stripe; an invoice in any other status is refused.
function voidStoredInvoice(state, id) {
  const stored = state.invoices.get(id);
  if (!stored) throw stripeMissingError(id);
  if (stored.status !== OPEN_INVOICE_STATUS) {
    throw new Stripe.errors.StripeInvalidRequestError({ message: `You can only void open invoices (${id} is ${stored.status}).`, type: 'invalid_request_error' });
  }
  stored.status = VOID_INVOICE_STATUS;
  return structuredClone(stored);
}

/**
 * Makes the Stripe fake answer invoices like the API: `payments` only when expanded, and `invoices.voidInvoice` for open invoices.
 * @param {object} fake - the fake of stripe-billing-fixtures.js, after its reset() (call it again before each test)
 * @returns {object} the same fake
 */
export function useIncludablePayments(fake) {
  const { state } = fake;
  const baseUpdate = fake.subscriptions.update.getMockImplementation();
  const baseRetrieve = fake.subscriptions.retrieve.getMockImplementation();
  fake.invoices.retrieve.mockImplementation(async (id, params) => readInvoice(state, id, expands(params, PAYMENTS_FIELD)));
  fake.subscriptions.update.mockImplementation(async (id, params = {}, options) => expandLatestInvoice(state, await baseUpdate(id, params, options), params));
  fake.subscriptions.retrieve.mockImplementation(async (id, params) => expandLatestInvoice(state, await baseRetrieve(id, params), params));
  fake.invoices.voidInvoice ??= vi.fn();
  fake.invoices.voidInvoice.mockImplementation(async (id) => voidStoredInvoice(state, id));
  return fake;
}

// Builds the error Stripe answers for a price that is no longer in the catalog.
export function missingPriceError(priceId, param) {
  return new Stripe.errors.StripeInvalidRequestError({ message: `No such price: '${priceId}'`, type: 'invalid_request_error', code: RESOURCE_MISSING, param });
}

// Throws like Stripe when a call names a price the catalog no longer holds as active.
function assertActivePrices(state, priceIds, param) {
  for (const priceId of priceIds) {
    const price = state.prices.find((candidate) => candidate.id === priceId);
    if (!price || !price.active) throw missingPriceError(priceId, param);
  }
}

/**
 * Makes the Checkout Session creation and the subscription update of the fake refuse an inactive or unknown price, as Stripe does.
 * @param {object} fake - the fake of stripe-billing-fixtures.js, after its reset() (call it again before each test)
 * @returns {object} the same fake
 */
export function useStrictPrices(fake) {
  const { state } = fake;
  const baseCreate = fake.checkout.sessions.create.getMockImplementation();
  const baseUpdate = fake.subscriptions.update.getMockImplementation();
  fake.checkout.sessions.create.mockImplementation(async (params = {}, options) => {
    assertActivePrices(state, (params.line_items ?? []).map((item) => item.price), 'line_items[0][price]');
    return baseCreate(params, options);
  });
  fake.subscriptions.update.mockImplementation(async (id, params = {}, options) => {
    assertActivePrices(state, (params.items ?? []).map((item) => item.price).filter(Boolean), 'items[0][price]');
    return baseUpdate(id, params, options);
  });
  return fake;
}

/**
 * Re-syncs one catalog price like `npm run stripe:sync` after a price change: the old price is archived and a new active price takes its lookup key.
 * @param {object} fake - the Stripe fake
 * @param {string} priceId - id of the price in use
 * @returns {string} id of the new price
 */
export function resyncCatalogPrice(fake, priceId) {
  const old = fake.state.prices.find((price) => price.id === priceId);
  const replacement = { ...structuredClone(old), id: `${old.id}_${RESYNCED_SUFFIX}`, active: true };
  old.active = false;
  old.lookup_key = null;
  fake.state.prices.push(replacement);
  return replacement.id;
}

// Wraps one model delegate so each write is logged with the scope (root client or transaction) it ran in.
function recordingModel(delegate, model, scope, log) {
  return new Proxy(delegate, {
    get(target, operation) {
      const original = target[operation];
      if (typeof operation !== 'string' || !WRITE_OPERATIONS.includes(operation) || typeof original !== 'function') return original;
      return (args) => {
        log.push({ kind: 'write', scope, model, operation, args });
        return original.call(target, args);
      };
    },
  });
}

// Wraps a Prisma client so model writes are logged under the scope, and $transaction opens a new numbered scope.
function recordingClient(prisma, scope, state) {
  return new Proxy(prisma, {
    get(target, property) {
      if (property === '$transaction') {
        return async (work, options) => {
          if (typeof work !== 'function') return target.$transaction(work, options);
          state.transactions += 1;
          const txScope = `tx-${state.transactions}`;
          return target.$transaction(() => work(recordingClient(prisma, txScope, state)), options);
        };
      }
      const value = target[property];
      if (typeof property !== 'string' || property.startsWith('$') || typeof value !== 'object' || value === null) return value;
      return recordingModel(value, property, scope, state.log);
    },
  });
}

/**
 * Wraps a billing world client so every model write is logged with the scope it ran in ('root' or 'tx-<n>').
 * @param {object} prisma - the world client
 * @returns {{ prisma: object, log: Array<object>, mark: (label: string) => void }} `mark` adds a marker entry (e.g. when Stripe answered)
 */
export function recordingPrisma(prisma) {
  const state = { transactions: 0, log: [] };
  return {
    prisma: recordingClient(prisma, ROOT_SCOPE, state),
    log: state.log,
    mark: (label) => state.log.push({ kind: 'mark', label }),
  };
}
