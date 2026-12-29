import { ASAAS_CYCLES, FOUNDER_DISCOUNT_TIERS, PURCHASABLE_TIERS, isPurchasableTier } from '../constants/platform-plan.js';
import { STRIPE_CURRENCY, STRIPE_INTERVALS } from '../constants/stripe-billing.js';
import { getBillingSettings, getPlanPrice } from '../helpers/platform-billing.js';
import { callStripe, isStripeMissing, stripeFailure } from './stripe-client.js';

const LOOKUP_KEY_PREFIX = 'teufit';
const FOUNDER_SUFFIX = 'founder';
const CENTS_PER_UNIT = 100;
const LOOKUP_KEY_PATTERN = /^teufit_([a-z]+)_([a-z]+)(_founder)?$/;
const priceIdsByClient = new WeakMap();
const INVALID_REQUEST_TYPE = 'invalid_request_error';
const PRICE_PARAM_PATTERN = /price/;

// Lookup key of a catalog price: teufit_<tier>_<cycle>[_founder], all lower case.
export function priceLookupKey(tier, cycle, founder = false) {
  const parts = [LOOKUP_KEY_PREFIX, tier.toLowerCase(), cycle.toLowerCase()];
  if (founder) parts.push(FOUNDER_SUFFIX);
  return parts.join('_');
}

// Describes one catalog price from the plan constants: amount in whole cents, currency and interval.
function catalogEntry(tier, cycle, founder, settings) {
  const { amount } = getPlanPrice(tier, cycle, founder, settings);
  return {
    tier,
    cycle,
    founder,
    lookupKey: priceLookupKey(tier, cycle, founder),
    unitAmount: Math.round(amount * CENTS_PER_UNIT),
    currency: STRIPE_CURRENCY,
    interval: STRIPE_INTERVALS[cycle],
  };
}

/**
 * Lists every price the Stripe catalog must hold: list and founder prices of each purchasable tier and cycle (STARTER has no founder price).
 * @param {object} [settings] - billing settings (founder discount), read from the config by default
 * @returns {Array<{ tier: string, cycle: string, founder: boolean, lookupKey: string, unitAmount: number, currency: string, interval: string }>}
 */
export function buildCatalogSpec(settings = getBillingSettings()) {
  const cycles = Object.values(ASAAS_CYCLES);
  return PURCHASABLE_TIERS.flatMap((tier) => {
    const founderOptions = FOUNDER_DISCOUNT_TIERS.includes(tier) ? [false, true] : [false];
    return cycles.flatMap((cycle) => founderOptions.map((founder) => catalogEntry(tier, cycle, founder, settings)));
  });
}

// Cache of the price ids one Stripe client already resolved, by lookup key.
function cacheOf(stripe) {
  if (!priceIdsByClient.has(stripe)) priceIdsByClient.set(stripe, new Map());
  return priceIdsByClient.get(stripe);
}

/**
 * Finds the id of the active price holding a lookup key, asking Stripe once per key and client.
 * @param {object} stripe - Stripe client
 * @param {string} lookupKey
 * @returns {Promise<string>} throws 502 platformPlan.checkoutFailed when Stripe fails or the catalog was never synced
 */
export async function resolvePriceId(stripe, lookupKey) {
  const cache = cacheOf(stripe);
  if (cache.has(lookupKey)) return cache.get(lookupKey);
  const { data } = await callStripe(() => stripe.prices.list({ lookup_keys: [lookupKey], active: true, limit: 1 }));
  const priceId = data?.[0]?.id;
  if (!priceId) throw stripeFailure(null);
  cache.set(lookupKey, priceId);
  return priceId;
}

// Whether Stripe refused a price of the call: unknown, or archived by a re-sync (an invalid request about a price param).
function isPriceRefused(error) {
  if (isStripeMissing(error)) return true;
  return error?.rawType === INVALID_REQUEST_TYPE && PRICE_PARAM_PATTERN.test(error?.param ?? '');
}

/**
 * Runs a Stripe call naming catalog prices; a price Stripe no longer has (re-sync) drops the cached ids so the next call re-resolves.
 * @param {object} stripe - Stripe client
 * @param {() => Promise<any>} call
 * @returns {Promise<any>} throws 502 platformPlan.checkoutFailed on any Stripe failure
 */
export async function callWithCatalogPrices(stripe, call) {
  try {
    return await call();
  } catch (error) {
    if (isPriceRefused(error)) priceIdsByClient.delete(stripe);
    throw stripeFailure(error);
  }
}

// Id of the price that bills a tier for the cycle; a founder-eligible trainer gets the founder price of the tiers that have one.
export function resolvePlanPriceId(stripe, tier, cycle, founderEligible) {
  const founder = Boolean(founderEligible) && FOUNDER_DISCOUNT_TIERS.includes(tier);
  return resolvePriceId(stripe, priceLookupKey(tier, cycle ?? ASAAS_CYCLES.MONTHLY, founder));
}

// Cycle of a Stripe price from its recurring interval (yearly or monthly).
function cycleOfInterval(interval) {
  return interval === STRIPE_INTERVALS.YEARLY ? ASAAS_CYCLES.YEARLY : ASAAS_CYCLES.MONTHLY;
}

// Tier and founder flag a price stands for: its metadata, or its lookup key; null for a price outside the catalog.
function readTierOfPrice(price) {
  const metadataTier = price?.metadata?.tier;
  if (isPurchasableTier(metadataTier)) return { tier: metadataTier, founder: price.metadata.founder === 'true' };
  const match = LOOKUP_KEY_PATTERN.exec(price?.lookup_key ?? '');
  const tier = match?.[1]?.toUpperCase();
  return isPurchasableTier(tier) ? { tier, founder: Boolean(match[3]) } : null;
}

/**
 * Reads what a Stripe price bills: tier, cycle, founder flag and amount in BRL.
 * @param {object} price - Stripe price object
 * @returns {{ tier: string, cycle: string, founder: boolean, amount: number } | null} null for a price outside the catalog
 */
export function readPriceTerms(price) {
  const tierOfPrice = readTierOfPrice(price);
  if (!tierOfPrice) return null;
  return {
    ...tierOfPrice,
    cycle: cycleOfInterval(price.recurring?.interval),
    amount: Number(price.unit_amount ?? 0) / CENTS_PER_UNIT,
  };
}
