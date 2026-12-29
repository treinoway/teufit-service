import { STRIPE_PORTAL_CONFIGURATION_MARKER } from '../constants/stripe-billing.js';
import { callStripe } from './stripe-client.js';

const LIST_LIMIT = 100;
const configurationIdsByClient = new WeakMap();

// Whether a Billing Portal configuration is the one `npm run stripe:sync` manages.
export function isTeufitPortalConfiguration(configuration) {
  return Object.entries(STRIPE_PORTAL_CONFIGURATION_MARKER).every(([key, value]) => configuration?.metadata?.[key] === value);
}

/**
 * Finds the id of the Teufit Billing Portal configuration, asking Stripe until it is found (then cached per client).
 * @param {object} stripe - Stripe client
 * @returns {Promise<string | null>} null when the catalog was never synced: the account default configuration is used
 */
export async function resolvePortalConfigurationId(stripe) {
  if (configurationIdsByClient.has(stripe)) return configurationIdsByClient.get(stripe);
  const { data } = await callStripe(() => stripe.billingPortal.configurations.list({ active: true, limit: LIST_LIMIT }));
  const configuration = (data ?? []).find(isTeufitPortalConfiguration);
  if (!configuration) return null;
  configurationIdsByClient.set(stripe, configuration.id);
  return configuration.id;
}
