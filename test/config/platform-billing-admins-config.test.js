import { describe, it, expect, vi, afterEach } from 'vitest';

import { ADMINS_BILLING_MODE } from '../helpers/platform-billing-admins.js';

const BILLING_VARIABLE = 'PLATFORM_BILLING_ENABLED';
const TEST_ENV = 'test';
const ADMINS_SPELLINGS = ['admins', 'ADMINS', 'Admins', '  admins  '];
const UNCHANGED_VALUES = [
  ['true', true],
  ['TRUE', true],
  ['1', true],
  ['yes', true],
  ['false', false],
  ['0', false],
  ['admin', false],
  ['admins-only', false],
  ['everyone', false],
  ['', false],
];

// Loads a fresh config snapshot with PLATFORM_BILLING_ENABLED set to the given value (undefined leaves it unset).
async function loadBillingConfig(value) {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', TEST_ENV);
  vi.stubEnv(BILLING_VARIABLE, value);
  return (await import('../../config/index.js')).default.platformBilling;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('config.platformBilling.enabled parsed from PLATFORM_BILLING_ENABLED', () => {
  it.each(ADMINS_SPELLINGS)('should parse %j to the admins mode', async (value) => {
    const platformBilling = await loadBillingConfig(value);

    expect(platformBilling.enabled).toBe(ADMINS_BILLING_MODE);
  });

  it.each(UNCHANGED_VALUES)('should keep parsing %j to %s', async (value, expected) => {
    const platformBilling = await loadBillingConfig(value);

    expect(platformBilling.enabled).toBe(expected);
  });

  it('should keep billing off when the variable is unset', async () => {
    const platformBilling = await loadBillingConfig(undefined);

    expect(platformBilling.enabled).toBe(false);
  });
});
