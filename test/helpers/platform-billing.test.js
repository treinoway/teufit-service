import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import {
  addBillingCycle,
  addDays,
  getBillingSettings,
  getListPrice,
  getPlanPrice,
  isBillingEnabled,
  nextFounderEligibleUntil,
  normalizeTaxId,
  resolveFounderState,
  resolvePeriodStart,
  roundMoney,
} from '../../src/helpers/platform-billing.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import {
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_GRACE_DAYS,
  FOUNDER_PRICES,
  INVALID_CPF_CHECK_DIGITS,
  INVALID_CPF_REPEATED,
  LIST_PRICES,
  TRIAL_DAYS,
  VALID_CNPJ,
  VALID_CPF,
  VALID_CPF_FORMATTED,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from './platform-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const VALID_CNPJ_FORMATTED = '11.222.333/0001-81';
const SECOND_VALID_CPF = '11144477735';
const SECOND_VALID_CNPJ = '11444777000161';
const INVALID_CNPJ_CHECK_DIGITS = '11222333000100';
const INVALID_CNPJ_REPEATED = '00000000000000';
const ALPHANUMERIC_CNPJ = '12.ABC.345/01DE-35';
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_helper_1';
const STRIPE_SUBSCRIPTION_ID = 'sub_stripe_helper_1';
const STORED_WINDOW = new Date(NOW.getTime() + 5 * DAY_MS);
const NO_OFFER = Object.freeze({ eligible: false, active: false, discountPercent: FOUNDER_DISCOUNT_PERCENT, expiresAt: null });

// Builds a subscription row with no provider link, cycle, price or founder offer, plus the given columns.
function rowOf(overrides) {
  return {
    tier: FREE,
    status: ACTIVE,
    stripeSubscriptionId: null,
    asaasSubscriptionId: null,
    checkoutPendingSince: null,
    billingCycle: null,
    priceAmount: null,
    founderPricing: false,
    founderEligibleUntil: null,
    ...overrides,
  };
}

// Rows that started a subscription at the list price, each with a founder window still stored.
const STARTED_AT_LIST_PRICE = [
  ['STARTER on Stripe', { tier: STARTER, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY }],
  ['PRO on Stripe', { tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: YEARLY }],
  ['DIAMOND on Asaas', { tier: DIAMOND, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, billingCycle: MONTHLY }],
  ['a legacy Asaas link without a cycle', { tier: STARTER, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID }],
  ['a billing cycle whose provider link is gone', { tier: PRO, billingCycle: MONTHLY }],
  ['a past-due STARTER', { tier: STARTER, status: PAST_DUE, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY }],
].map(([label, columns]) => [label, rowOf({ ...columns, founderEligibleUntil: STORED_WINDOW })]);

// Rows that never started a subscription, each with a founder window still stored.
const NOT_STARTED = [
  ['FREE', { tier: FREE }],
  ['FREE with an unpaid founder checkout open', { tier: FREE, checkoutPendingSince: NOW, billingCycle: MONTHLY, founderPricing: true }],
  ['a legacy TRIALING row', { tier: DIAMOND, status: TRIALING }],
  ['a legacy TRIALING row with a cycle', { tier: DIAMOND, status: TRIALING, billingCycle: YEARLY }],
  ['an admin grant of a paid tier', { tier: PRO }],
].map(([label, columns]) => [label, rowOf({ ...columns, founderEligibleUntil: STORED_WINDOW })]);

afterEach(() => {
  restoreBillingConfig();
});

describe('normalizeTaxId', () => {
  describe('CPF', () => {
    it.each([
      ['bare digits', VALID_CPF, VALID_CPF],
      ['the usual mask', VALID_CPF_FORMATTED, VALID_CPF],
      ['another valid number', SECOND_VALID_CPF, SECOND_VALID_CPF],
      ['spaces around and inside', ` 529 982 247 25 `, VALID_CPF],
      ['a number instead of a string', Number(VALID_CPF), VALID_CPF],
    ])('should answer the 11 digits for %s', (_label, input, expected) => {
      expect(normalizeTaxId(input)).toBe(expected);
    });

    it.each([
      ['wrong check digits', INVALID_CPF_CHECK_DIGITS],
      ['a wrong first check digit only', '52998224735'],
      ['a wrong second check digit only', '52998224726'],
      ['the same digit repeated', INVALID_CPF_REPEATED],
      ['a masked number with wrong check digits', '529.982.247-00'],
    ])('should answer null for %s', (_label, input) => {
      expect(normalizeTaxId(input)).toBeNull();
    });
  });

  describe('CNPJ', () => {
    it.each([
      ['bare digits', VALID_CNPJ, VALID_CNPJ],
      ['the usual mask', VALID_CNPJ_FORMATTED, VALID_CNPJ],
      ['another valid number', SECOND_VALID_CNPJ, SECOND_VALID_CNPJ],
    ])('should answer the 14 digits for %s', (_label, input, expected) => {
      expect(normalizeTaxId(input)).toBe(expected);
    });

    it.each([
      ['wrong check digits', INVALID_CNPJ_CHECK_DIGITS],
      ['a wrong second check digit only', '11222333000182'],
      ['the same digit repeated', INVALID_CNPJ_REPEATED],
      ['a masked number with wrong check digits', '11.222.333/0001-00'],
    ])('should answer null for %s', (_label, input) => {
      expect(normalizeTaxId(input)).toBeNull();
    });

    it('should reject an alphanumeric CNPJ, a format this validator does not support yet', () => {
      expect(normalizeTaxId(ALPHANUMERIC_CNPJ)).toBeNull();
    });
  });

  describe('wrong lengths and missing values', () => {
    it.each([
      ['10 digits', '5299822472'],
      ['12 digits', '529982247250'],
      ['13 digits', '1122233300018'],
      ['15 digits', '112223330001810'],
      ['a valid CPF followed by an extra digit', `${VALID_CPF}0`],
      ['letters only', 'abcdefghijk'],
      ['an empty string', ''],
      ['only mask characters', '...-'],
      ['null', null],
      ['undefined', undefined],
    ])('should answer null for %s', (_label, input) => {
      expect(normalizeTaxId(input)).toBeNull();
    });
  });
});

describe('getBillingSettings', () => {
  it('should read the flag and the beta end as a Date at call time', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });

    expect(getBillingSettings()).toEqual({
      enabled: true,
      betaEndsAt: BETA_END,
      founderSignupEndsAt: null,
      trialDays: TRIAL_DAYS,
      founderDiscountPercent: FOUNDER_DISCOUNT_PERCENT,
      founderGraceDays: FOUNDER_GRACE_DAYS,
    });
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['an unparseable value', 'not-a-date'],
  ])('should answer betaEndsAt null for %s', (_label, betaEndDate) => {
    enableBilling({ betaEndDate });

    expect(getBillingSettings().betaEndsAt).toBeNull();
  });

  it('should read the founder signup deadline as a Date at call time', () => {
    enableBilling({ founderSignupEndDate: STORED_WINDOW.toISOString() });

    expect(getBillingSettings().founderSignupEndsAt).toEqual(STORED_WINDOW);
  });

  it.each([
    ['null', null],
    ['an empty string', ''],
    ['an unparseable value', 'not-a-date'],
  ])('should answer founderSignupEndsAt null for %s', (_label, founderSignupEndDate) => {
    enableBilling({ founderSignupEndDate });

    expect(getBillingSettings().founderSignupEndsAt).toBeNull();
  });

  it.each([
    ['false', false, false],
    ['true', true, true],
    ['the string "true" (only the boolean switches billing on)', 'true', false],
    ['undefined', undefined, false],
  ])('should report isBillingEnabled for enabled = %s', (_label, enabled, expected) => {
    setBillingConfig({ enabled });

    expect(isBillingEnabled()).toBe(expected);
  });
});

describe('money and date helpers', () => {
  it.each([
    [25.004, 25],
    [25.005, 25.01],
    [1.6666666, 1.67],
    [50.000000000000007, 50],
    [0, 0],
  ])('should round %d to %d', (amount, expected) => {
    expect(roundMoney(amount)).toBe(expected);
  });

  it.each([
    ['30 days', 30, new Date(NOW.getTime() + 30 * DAY_MS)],
    ['a negative number of days', -7, new Date(NOW.getTime() - 7 * DAY_MS)],
    ['half a day', 0.5, new Date(NOW.getTime() + DAY_MS / 2)],
    ['zero days', 0, NOW],
  ])('should add %s to a date', (_label, days, expected) => {
    expect(addDays(NOW, days)).toEqual(expected);
  });

  it.each([
    ['MONTHLY', MONTHLY, '2027-03-10T00:00:00.000Z', '2027-04-10T00:00:00.000Z'],
    ['YEARLY', YEARLY, '2027-03-10T00:00:00.000Z', '2028-03-10T00:00:00.000Z'],
    ['a legacy null cycle (monthly)', null, '2027-03-10T00:00:00.000Z', '2027-04-10T00:00:00.000Z'],
    ['MONTHLY across the end of the year', MONTHLY, '2027-12-10T00:00:00.000Z', '2028-01-10T00:00:00.000Z'],
  ])('should end a %s period one cycle after its start', (_label, billingCycle, start, expected) => {
    expect(addBillingCycle(new Date(start), billingCycle).toISOString()).toBe(expected);
  });

  it('should not change the date it is given', () => {
    const start = new Date('2027-03-10T00:00:00.000Z');

    addBillingCycle(start, YEARLY);

    expect(start.toISOString()).toBe('2027-03-10T00:00:00.000Z');
  });
});

describe('resolvePeriodStart', () => {
  const periodEnd = new Date('2027-05-01T12:00:00.000Z');

  it('should answer the stored start when there is one', () => {
    const currentPeriodStart = new Date('2027-04-03T12:00:00.000Z');

    expect(resolvePeriodStart({ currentPeriodStart, currentPeriodEnd: periodEnd, billingCycle: MONTHLY })).toBe(currentPeriodStart);
  });

  it.each([
    ['one month before the end for MONTHLY', MONTHLY, '2027-04-01T12:00:00.000Z'],
    ['one year before the end for YEARLY', YEARLY, '2026-05-01T12:00:00.000Z'],
    ['one month before the end for a legacy null cycle', null, '2027-04-01T12:00:00.000Z'],
  ])('should derive %s when the start was never stored', (_label, billingCycle, expected) => {
    const start = resolvePeriodStart({ currentPeriodStart: null, currentPeriodEnd: periodEnd, billingCycle });

    expect(start.toISOString()).toBe(expected);
  });

  it('should answer null when neither the start nor the end is known', () => {
    expect(resolvePeriodStart({ currentPeriodStart: null, currentPeriodEnd: null, billingCycle: MONTHLY })).toBeNull();
  });
});

describe('prices', () => {
  it.each([
    [STARTER, MONTHLY, LIST_PRICES.STARTER.monthly],
    [STARTER, YEARLY, LIST_PRICES.STARTER.yearly],
    [DIAMOND, MONTHLY, LIST_PRICES.DIAMOND.monthly],
    [DIAMOND, YEARLY, LIST_PRICES.DIAMOND.yearly],
    [PRO, null, LIST_PRICES.PRO.monthly],
  ])('should list %s %s at %d', (tier, billingCycle, expected) => {
    expect(getListPrice(tier, billingCycle)).toBe(expected);
  });

  it.each([
    [PRO, MONTHLY, FOUNDER_PRICES.PRO.monthly],
    [PRO, YEARLY, FOUNDER_PRICES.PRO.yearly],
    [DIAMOND, MONTHLY, FOUNDER_PRICES.DIAMOND.monthly],
  ])('should price %s %s at the founder price %d for a founder', (tier, billingCycle, amount) => {
    enableBilling();

    expect(getPlanPrice(tier, billingCycle, true)).toEqual({
      listAmount: getListPrice(tier, billingCycle),
      amount,
      founderApplied: true,
    });
  });

  it('should price STARTER at list price even for a founder', () => {
    enableBilling();

    expect(getPlanPrice(STARTER, MONTHLY, true)).toEqual({
      listAmount: LIST_PRICES.STARTER.monthly,
      amount: LIST_PRICES.STARTER.monthly,
      founderApplied: false,
    });
  });

  it('should price at list price without founder eligibility', () => {
    enableBilling();

    expect(getPlanPrice(PRO, YEARLY, false)).toEqual({
      listAmount: LIST_PRICES.PRO.yearly,
      amount: LIST_PRICES.PRO.yearly,
      founderApplied: false,
    });
  });

  it('should follow the configured founder discount', () => {
    enableBilling({ founderDiscountPercent: 50 });

    expect(getPlanPrice(DIAMOND, YEARLY, true).amount).toBe(Math.floor(LIST_PRICES.DIAMOND.yearly / 2));
  });
});

describe('resolveFounderState', () => {
  beforeEach(() => {
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  it.each(STARTED_AT_LIST_PRICE)('should ignore the stored window for a subscription started at the list price: %s', (_label, row) => {
    expect(resolveFounderState(row, NOW)).toEqual(NO_OFFER);
  });

  it.each(NOT_STARTED)('should keep the offer open until the stored window for a row that never subscribed: %s', (_label, row) => {
    expect(resolveFounderState(row, NOW)).toEqual({
      eligible: true,
      active: false,
      discountPercent: FOUNDER_DISCOUNT_PERCENT,
      expiresAt: STORED_WINDOW,
    });
  });

  it('should keep the offer of an admin grant of a paid tier while its founder checkout is open and unpaid', () => {
    const grant = rowOf({ tier: PRO, checkoutPendingSince: NOW, billingCycle: MONTHLY, founderPricing: true, founderEligibleUntil: STORED_WINDOW });

    expect(resolveFounderState(grant, NOW)).toMatchObject({ eligible: true, active: false, expiresAt: STORED_WINDOW });
  });

  it.each([
    ['on Stripe', { stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID }],
    ['on Asaas', { asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID }],
    ['past due', { stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, status: PAST_DUE }],
    ['whose window has expired', { stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) }],
  ])('should answer eligible and active for a paid founder subscription %s', (_label, columns) => {
    const row = rowOf({ tier: PRO, billingCycle: MONTHLY, founderPricing: true, ...columns });

    expect(resolveFounderState(row, NOW)).toEqual({
      eligible: true,
      active: true,
      discountPercent: FOUNDER_DISCOUNT_PERCENT,
      expiresAt: null,
    });
  });

  it.each([
    ['without a bought plan', {}],
    ['with a STARTER trial still unpaid', { pendingTier: STARTER, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY }],
    ['with a founder PRO trial still unpaid', { pendingTier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY, founderPricing: true }],
  ])('should keep the offer of a BETA trainer %s', (_label, columns) => {
    expect(resolveFounderState(rowOf({ tier: BETA, ...columns }), NOW)).toEqual({
      eligible: true,
      active: false,
      discountPercent: FOUNDER_DISCOUNT_PERCENT,
      expiresAt: FOUNDER_EXPIRY_AFTER_BETA,
    });
  });

  it.each([
    ['an expired window', rowOf({ founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) })],
    ['no window', rowOf({})],
    ['no row', null],
  ])('should answer no offer for a FREE trainer with %s', (_label, row) => {
    expect(resolveFounderState(row, NOW)).toEqual(NO_OFFER);
  });
});

describe('nextFounderEligibleUntil', () => {
  it.each(STARTED_AT_LIST_PRICE)('should drop the stored window of a subscription started at the list price: %s', (_label, row) => {
    enableBilling({ betaEndDate: BETA_END_DATE });

    expect(nextFounderEligibleUntil(row, NOW)).toBeNull();
  });

  it.each([
    ['with no stored window', null],
    ['with a stored window', STORED_WINDOW],
  ])('should open no new window when a founder-priced subscription %s ends', (_label, founderEligibleUntil) => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const row = rowOf({ tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY, founderPricing: true, founderEligibleUntil });

    expect(nextFounderEligibleUntil(row, NOW)).toBeNull();
  });

  it.each(NOT_STARTED)('should keep the stored window of a row that never subscribed: %s', (_label, row) => {
    enableBilling({ betaEndDate: BETA_END_DATE });

    expect(nextFounderEligibleUntil(row, NOW)).toEqual(STORED_WINDOW);
  });

  it('should answer null for a row that never had the founder offer', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });

    expect(nextFounderEligibleUntil(rowOf({ tier: FREE }), NOW)).toBeNull();
  });

  it('should answer the beta end plus the grace days for a BETA subscription', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const beforeBetaEnd = new Date(BETA_END.getTime() - 20 * DAY_MS);

    expect(nextFounderEligibleUntil(rowOf({ tier: BETA }), beforeBetaEnd)).toEqual(FOUNDER_EXPIRY_AFTER_BETA);
  });

  it('should not stretch the window of a BETA founder whose bought plan ends unpaid after the beta', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const row = rowOf({ tier: BETA, pendingTier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, billingCycle: MONTHLY, founderPricing: true });

    expect(nextFounderEligibleUntil(row, NOW)).toEqual(FOUNDER_EXPIRY_AFTER_BETA);
  });

  it('should answer null for a BETA subscription when the beta has no end date', () => {
    enableBilling({ betaEndDate: null });

    expect(nextFounderEligibleUntil({ tier: BETA, founderPricing: false, founderEligibleUntil: null }, NOW)).toBeNull();
  });
});
