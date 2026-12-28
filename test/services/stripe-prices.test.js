import { describe, it, expect, beforeEach } from 'vitest';

import { buildCatalogSpec, priceLookupKey, resolvePriceId } from '../../src/billing/stripe-prices.js';
import { syncStripeCatalog } from '../../scripts/stripe-sync.js';
import { AppError } from '../../src/errors/app-error.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { CATALOG_PRICE_SPECS, createStripeFake, lookupKeyOf, priceIdOf } from '../helpers/stripe-billing-fixtures.js';

const { STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const CURRENCY = 'brl';
const INTERVALS = Object.freeze({ MONTHLY: 'month', YEARLY: 'year' });
const CATALOG_SIZE = CATALOG_PRICE_SPECS.length;
const PRODUCT_COUNT = 3;
const STALE_PRO_MONTHLY_CENTS = 6990;
const BAD_GATEWAY = 502;
const CHECKOUT_FAILED = 'platformPlan.checkoutFailed';

// Lists the params of every prices.create call of a fake.
function createdPrices(fake) {
  return fake.prices.create.mock.calls.map(([params]) => params);
}

describe('priceLookupKey', () => {
  it.each([
    [PRO, MONTHLY, false, 'teufit_pro_monthly'],
    [PRO, YEARLY, false, 'teufit_pro_yearly'],
    [PRO, MONTHLY, true, 'teufit_pro_monthly_founder'],
    [DIAMOND, YEARLY, true, 'teufit_diamond_yearly_founder'],
    [STARTER, MONTHLY, false, 'teufit_starter_monthly'],
  ])('should name %s %s founder=%s as %s', (tier, cycle, founder, expected) => {
    expect(priceLookupKey(tier, cycle, founder)).toBe(expected);
  });
});

describe('buildCatalogSpec', () => {
  it('should list the list and founder prices of STARTER/PRO/DIAMOND × MONTHLY/YEARLY, STARTER without a founder price', () => {
    const spec = buildCatalogSpec();

    expect(spec.map((entry) => entry.lookupKey).sort()).toEqual(CATALOG_PRICE_SPECS.map((entry) => lookupKeyOf(entry.tier, entry.cycle, entry.founder)).sort());
  });

  it.each(CATALOG_PRICE_SPECS)('should price $tier $cycle founder=$founder at $unitAmount cents from the plan constants', (expected) => {
    const entry = buildCatalogSpec().find((candidate) => candidate.lookupKey === lookupKeyOf(expected.tier, expected.cycle, expected.founder));

    expect(entry).toMatchObject({
      tier: expected.tier,
      cycle: expected.cycle,
      founder: expected.founder,
      unitAmount: expected.unitAmount,
      currency: CURRENCY,
      interval: INTERVALS[expected.cycle],
    });
  });

  it('should hold whole cents only (Stripe takes integer unit amounts)', () => {
    expect(buildCatalogSpec().every((entry) => Number.isInteger(entry.unitAmount))).toBe(true);
  });
});

describe('resolvePriceId', () => {
  let stripe;

  beforeEach(() => {
    stripe = createStripeFake();
  });

  it('should find the price by its lookup key, never by a hard-coded id', async () => {
    const priceId = await resolvePriceId(stripe, lookupKeyOf(PRO, MONTHLY));

    expect(priceId).toBe(priceIdOf(PRO, MONTHLY));
    expect(stripe.prices.list).toHaveBeenCalledWith(expect.objectContaining({ lookup_keys: [lookupKeyOf(PRO, MONTHLY)] }));
  });

  it('should ask Stripe once per lookup key and client, then answer from the cache', async () => {
    await resolvePriceId(stripe, lookupKeyOf(DIAMOND, YEARLY, true));
    const second = await resolvePriceId(stripe, lookupKeyOf(DIAMOND, YEARLY, true));

    expect(second).toBe(priceIdOf(DIAMOND, YEARLY, true));
    expect(stripe.prices.list).toHaveBeenCalledTimes(1);
  });

  it('should not share the cache between two clients', async () => {
    const otherStripe = createStripeFake();

    await resolvePriceId(stripe, lookupKeyOf(PRO, YEARLY));
    await resolvePriceId(otherStripe, lookupKeyOf(PRO, YEARLY));

    expect(otherStripe.prices.list).toHaveBeenCalledTimes(1);
  });

  it('should fail with 502 platformPlan.checkoutFailed when the catalog was not synced', async () => {
    const emptyStripe = createStripeFake({ catalog: false });

    const failure = await resolvePriceId(emptyStripe, lookupKeyOf(PRO, MONTHLY)).catch((error) => error);

    expect(failure).toBeInstanceOf(AppError);
    expect(failure).toMatchObject({ httpStatus: BAD_GATEWAY, messageCode: CHECKOUT_FAILED });
  });
});

describe('syncStripeCatalog (npm run stripe:sync)', () => {
  let stripe;

  beforeEach(() => {
    stripe = createStripeFake({ catalog: false });
  });

  describe('on an empty Stripe account', () => {
    beforeEach(async () => {
      await syncStripeCatalog(stripe);
    });

    it('should create one product per purchasable tier', () => {
      expect(stripe.products.create).toHaveBeenCalledTimes(PRODUCT_COUNT);
    });

    it('should create every catalog price with its lookup key, amount, currency and interval', () => {
      const created = createdPrices(stripe);

      expect(created).toHaveLength(CATALOG_SIZE);
      for (const spec of CATALOG_PRICE_SPECS) {
        expect(created).toContainEqual(
          expect.objectContaining({
            lookup_key: lookupKeyOf(spec.tier, spec.cycle, spec.founder),
            unit_amount: spec.unitAmount,
            currency: CURRENCY,
            recurring: expect.objectContaining({ interval: INTERVALS[spec.cycle] }),
          }),
        );
      }
    });

    it('should put the prices of a tier on one product of that tier', () => {
      const productOf = (tier, cycle, founder) => createdPrices(stripe).find((price) => price.lookup_key === lookupKeyOf(tier, cycle, founder)).product;
      const productIds = stripe.state.products.map((product) => product.id);

      expect(productOf(PRO, MONTHLY, false)).toBe(productOf(PRO, YEARLY, true));
      expect(productOf(PRO, MONTHLY, false)).not.toBe(productOf(DIAMOND, MONTHLY, false));
      expect(productIds).toContain(productOf(STARTER, YEARLY, false));
    });

    it('should create a Billing Portal configuration allowing only the payment method update and the invoice history', () => {
      const [configuration] = stripe.state.portalConfigurations;

      expect(stripe.state.portalConfigurations).toHaveLength(1);
      expect(configuration.features.payment_method_update.enabled).toBe(true);
      expect(configuration.features.invoice_history.enabled).toBe(true);
      expect(Boolean(configuration.features.subscription_cancel?.enabled)).toBe(false);
      expect(Boolean(configuration.features.subscription_update?.enabled)).toBe(false);
    });
  });

  describe('run again on an account already synced', () => {
    beforeEach(async () => {
      await syncStripeCatalog(stripe);
      stripe.products.create.mockClear();
      stripe.prices.create.mockClear();
      stripe.billingPortal.configurations.create.mockClear();
      await syncStripeCatalog(stripe);
    });

    it('should create no product', () => {
      expect(stripe.products.create).not.toHaveBeenCalled();
    });

    it('should create no price', () => {
      expect(stripe.prices.create).not.toHaveBeenCalled();
    });

    it('should keep a single Billing Portal configuration', () => {
      expect(stripe.billingPortal.configurations.create).not.toHaveBeenCalled();
      expect(stripe.state.portalConfigurations).toHaveLength(1);
    });
  });

  describe('when a price amount changed in the constants', () => {
    beforeEach(async () => {
      await syncStripeCatalog(stripe);
      stripe.state.prices.find((price) => price.lookup_key === lookupKeyOf(PRO, MONTHLY)).unit_amount = STALE_PRO_MONTHLY_CENTS;
      stripe.prices.create.mockClear();
      await syncStripeCatalog(stripe);
    });

    it('should create a new price that takes over the lookup key (Stripe prices are immutable)', () => {
      expect(stripe.prices.create).toHaveBeenCalledTimes(1);
      expect(createdPrices(stripe)[0]).toEqual(
        expect.objectContaining({ lookup_key: lookupKeyOf(PRO, MONTHLY), unit_amount: 7990, transfer_lookup_key: true }),
      );
    });

    it('should leave the lookup key on the price with the current amount', async () => {
      const { data } = await stripe.prices.list({ lookup_keys: [lookupKeyOf(PRO, MONTHLY)] });

      expect(data.map((price) => price.unit_amount)).toEqual([7990]);
    });
  });
});
