import { pathToFileURL } from 'node:url';
import { PURCHASABLE_TIERS } from '../src/constants/platform-plan.js';
import { STRIPE_PORTAL_CONFIGURATION_MARKER } from '../src/constants/stripe-billing.js';
import { buildCatalogSpec } from '../src/billing/stripe-prices.js';
import { isTeufitPortalConfiguration } from '../src/billing/stripe-portal.js';

const PRODUCT_ID_PREFIX = 'teufit_';
const BRAND = 'Teufit';
const LIST_LIMIT = 100;
const PORTAL_HEADLINE = 'Teufit: gerencie seu cartão e suas faturas';

// Id of the Stripe product of a tier.
function productIdOf(tier) {
  return `${PRODUCT_ID_PREFIX}${tier.toLowerCase()}`;
}

// Creates the product of every purchasable tier that Stripe does not hold yet; answers the product id of each tier.
async function syncProducts(stripe) {
  const ids = PURCHASABLE_TIERS.map(productIdOf);
  const { data } = await stripe.products.list({ ids, limit: LIST_LIMIT });
  const existing = new Set((data ?? []).map((product) => product.id));
  for (const tier of PURCHASABLE_TIERS) {
    if (existing.has(productIdOf(tier))) continue;
    await stripe.products.create({ id: productIdOf(tier), name: `${BRAND} ${tier}`, metadata: { tier } });
  }
  return Object.fromEntries(PURCHASABLE_TIERS.map((tier) => [tier, productIdOf(tier)]));
}

// Whether a Stripe price already bills what the catalog entry says (prices are immutable, so a different amount needs a new one).
function matchesEntry(price, entry) {
  return price.unit_amount === entry.unitAmount && price.currency === entry.currency && price.recurring?.interval === entry.interval;
}

// Creates the price of a catalog entry, taking the lookup key over from any older price that held it.
function createPrice(stripe, entry, productId) {
  return stripe.prices.create({
    product: productId,
    currency: entry.currency,
    unit_amount: entry.unitAmount,
    recurring: { interval: entry.interval, interval_count: 1 },
    lookup_key: entry.lookupKey,
    transfer_lookup_key: true,
    metadata: { tier: entry.tier, cycle: entry.cycle, founder: String(entry.founder) },
  });
}

// Makes the lookup key of one entry point at an active price with the current amount; an outdated price is archived.
async function syncPrice(stripe, entry, productId) {
  const { data } = await stripe.prices.list({ lookup_keys: [entry.lookupKey], limit: LIST_LIMIT });
  const current = (data ?? []).find((price) => price.active !== false && matchesEntry(price, entry));
  if (current) return 'kept';
  await createPrice(stripe, entry, productId);
  for (const outdated of data ?? []) await stripe.prices.update(outdated.id, { active: false });
  return 'created';
}

// Features of the Billing Portal: update the card and see the invoices; plan changes and cancellation stay in the app.
function portalConfigurationParams() {
  return {
    business_profile: { headline: PORTAL_HEADLINE },
    features: {
      payment_method_update: { enabled: true },
      invoice_history: { enabled: true },
      customer_update: { enabled: false },
      subscription_cancel: { enabled: false },
      subscription_update: { enabled: false },
    },
    metadata: { ...STRIPE_PORTAL_CONFIGURATION_MARKER },
  };
}

// Creates the Billing Portal configuration once, or brings the existing one back to the expected features.
async function syncPortalConfiguration(stripe) {
  const { data } = await stripe.billingPortal.configurations.list({ limit: LIST_LIMIT });
  const existing = (data ?? []).find(isTeufitPortalConfiguration);
  if (existing) return stripe.billingPortal.configurations.update(existing.id, portalConfigurationParams());
  return stripe.billingPortal.configurations.create(portalConfigurationParams());
}

/**
 * Creates or updates, idempotently by lookup key, the products, prices and Billing Portal configuration of the plans.
 * @param {object} stripe - Stripe client
 * @returns {Promise<{ created: number, kept: number, portalConfigurationId: string }>}
 */
export async function syncStripeCatalog(stripe) {
  const productIds = await syncProducts(stripe);
  const counts = { created: 0, kept: 0 };
  for (const entry of buildCatalogSpec()) {
    counts[await syncPrice(stripe, entry, productIds[entry.tier])] += 1;
  }
  const portal = await syncPortalConfiguration(stripe);
  return { ...counts, portalConfigurationId: portal.id };
}

// Syncs the catalog of the Stripe account of STRIPE_SECRET_KEY.
async function main() {
  const { default: config } = await import('../config/index.js');
  const { createStripeClient } = await import('../src/billing/stripe-client.js');
  const stripe = createStripeClient(config);
  if (!stripe) throw new Error('STRIPE_SECRET_KEY is not set.');
  const summary = await syncStripeCatalog(stripe);
  console.log('stripe catalog synced:', summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error('stripe sync failed:', error?.message ?? error);
    process.exit(1);
  });
}
