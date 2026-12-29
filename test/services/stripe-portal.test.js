import { describe, it, expect, beforeEach } from 'vitest';

import { isTeufitPortalConfiguration, resolvePortalConfigurationId } from '../../src/billing/stripe-portal.js';
import { AppError } from '../../src/errors/app-error.js';
import { STRIPE_ERRORS, STRIPE_PORTAL_CONFIGURATION_MARKER } from '../../src/constants/stripe-billing.js';
import { createStripeFake, stripeApiError } from '../helpers/stripe-billing-fixtures.js';

const TEUFIT_CONFIGURATION_ID = 'bpc_teufit';
const ACCOUNT_DEFAULT_CONFIGURATION_ID = 'bpc_account_default';
const OTHER_APP_CONFIGURATION_ID = 'bpc_other_app';
const LIST_PARAMS = Object.freeze({ active: true, limit: 100 });

// Builds a Billing Portal configuration as Stripe lists it.
function portalConfiguration(id, metadata = {}) {
  return { id, object: 'billing_portal.configuration', active: true, is_default: false, metadata };
}

// Puts the given configurations in the fake's portal list.
function listPortalConfigurations(stripe, configurations) {
  stripe.state.portalConfigurations.push(...configurations);
}

describe('isTeufitPortalConfiguration', () => {
  it('should accept a configuration carrying the Teufit marker', () => {
    expect(isTeufitPortalConfiguration(portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER }))).toBe(true);
  });

  it('should accept the marker alongside other metadata keys', () => {
    const configuration = portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER, syncedBy: 'stripe:sync' });

    expect(isTeufitPortalConfiguration(configuration)).toBe(true);
  });

  it.each([
    ['another app value under the marker key', portalConfiguration(OTHER_APP_CONFIGURATION_ID, { app: 'someone-else' })],
    ['empty metadata', portalConfiguration(ACCOUNT_DEFAULT_CONFIGURATION_ID, {})],
    ['no metadata at all', { id: ACCOUNT_DEFAULT_CONFIGURATION_ID }],
    ['a null configuration', null],
    ['an undefined configuration', undefined],
  ])('should reject %s', (_label, configuration) => {
    expect(isTeufitPortalConfiguration(configuration)).toBe(false);
  });
});

describe('resolvePortalConfigurationId', () => {
  let stripe;

  beforeEach(() => {
    stripe = createStripeFake();
  });

  it('should return the id of the Teufit configuration, skipping the account default and other apps', async () => {
    listPortalConfigurations(stripe, [
      { ...portalConfiguration(ACCOUNT_DEFAULT_CONFIGURATION_ID), is_default: true },
      portalConfiguration(OTHER_APP_CONFIGURATION_ID, { app: 'someone-else' }),
      portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER }),
    ]);

    await expect(resolvePortalConfigurationId(stripe)).resolves.toBe(TEUFIT_CONFIGURATION_ID);
  });

  it('should list only active configurations, up to 100', async () => {
    await resolvePortalConfigurationId(stripe);

    expect(stripe.billingPortal.configurations.list).toHaveBeenCalledWith(LIST_PARAMS);
  });

  it('should cache the id per client: a second call does not ask Stripe again', async () => {
    listPortalConfigurations(stripe, [portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER })]);

    await resolvePortalConfigurationId(stripe);
    const second = await resolvePortalConfigurationId(stripe);

    expect(second).toBe(TEUFIT_CONFIGURATION_ID);
    expect(stripe.billingPortal.configurations.list).toHaveBeenCalledTimes(1);
  });

  it('should not share the cache between clients', async () => {
    const otherStripe = createStripeFake();
    listPortalConfigurations(stripe, [portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER })]);
    await resolvePortalConfigurationId(stripe);

    const otherId = await resolvePortalConfigurationId(otherStripe);

    expect(otherId).toBeNull();
    expect(otherStripe.billingPortal.configurations.list).toHaveBeenCalledTimes(1);
  });

  it('should return null when the catalog was never synced (only unmarked configurations)', async () => {
    listPortalConfigurations(stripe, [{ ...portalConfiguration(ACCOUNT_DEFAULT_CONFIGURATION_ID), is_default: true }]);

    await expect(resolvePortalConfigurationId(stripe)).resolves.toBeNull();
  });

  it('should return null when Stripe answers a list without data', async () => {
    stripe.billingPortal.configurations.list.mockResolvedValueOnce({ object: 'list', has_more: false });

    await expect(resolvePortalConfigurationId(stripe)).resolves.toBeNull();
  });

  it('should not cache a miss: once the catalog is synced, the next call finds the configuration', async () => {
    await resolvePortalConfigurationId(stripe);
    listPortalConfigurations(stripe, [portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER })]);

    const afterSync = await resolvePortalConfigurationId(stripe);

    expect(afterSync).toBe(TEUFIT_CONFIGURATION_ID);
    expect(stripe.billingPortal.configurations.list).toHaveBeenCalledTimes(2);
  });

  it('should turn a Stripe failure into the 502 AppError of the payment provider, and not cache it', async () => {
    stripe.billingPortal.configurations.list.mockRejectedValueOnce(stripeApiError());

    const failure = await resolvePortalConfigurationId(stripe).catch((error) => error);

    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({
      httpStatus: STRIPE_ERRORS.API_FAILED.status,
      error: STRIPE_ERRORS.API_FAILED.code,
      messageCode: STRIPE_ERRORS.API_FAILED.messageCode,
    });
    listPortalConfigurations(stripe, [portalConfiguration(TEUFIT_CONFIGURATION_ID, { ...STRIPE_PORTAL_CONFIGURATION_MARKER })]);
    await expect(resolvePortalConfigurationId(stripe)).resolves.toBe(TEUFIT_CONFIGURATION_ID);
  });
});
