import { describe, it, expect, afterEach } from 'vitest';

import {
  addBillingCycle,
  addDays,
  getBillingSettings,
  getListPrice,
  getPlanPrice,
  isBillingEnabled,
  nextFounderEligibleUntil,
  normalizeTaxId,
  resolvePeriodStart,
  roundMoney,
} from '../../src/helpers/platform-billing.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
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

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const VALID_CNPJ_FORMATTED = '11.222.333/0001-81';
const SECOND_VALID_CPF = '11144477735';
const SECOND_VALID_CNPJ = '11444777000161';
const INVALID_CNPJ_CHECK_DIGITS = '11222333000100';
const INVALID_CNPJ_REPEATED = '00000000000000';
const ALPHANUMERIC_CNPJ = '12.ABC.345/01DE-35';
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_helper_1';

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
    [PLATINUM, YEARLY, FOUNDER_PRICES.PLATINUM.yearly],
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

    expect(getPlanPrice(PLATINUM, YEARLY, true).amount).toBe(Math.floor(LIST_PRICES.PLATINUM.yearly / 2));
  });
});

describe('nextFounderEligibleUntil', () => {
  const graceAfterNow = new Date(NOW.getTime() + FOUNDER_GRACE_DAYS * DAY_MS);

  it('should answer null for a subscription that never had the founder offer', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });

    expect(nextFounderEligibleUntil({ tier: PRO, founderPricing: false, founderEligibleUntil: null }, NOW)).toBeNull();
  });

  it('should start the grace countdown from now for a founder-priced subscription', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const subscription = { tier: PRO, founderPricing: true, founderEligibleUntil: null, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID };

    expect(nextFounderEligibleUntil(subscription, NOW)).toEqual(graceAfterNow);
  });

  it('should answer the beta end plus the grace days for a BETA subscription', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const beforeBetaEnd = new Date(BETA_END.getTime() - 20 * DAY_MS);

    expect(nextFounderEligibleUntil({ tier: BETA, founderPricing: false, founderEligibleUntil: null }, beforeBetaEnd)).toEqual(
      FOUNDER_EXPIRY_AFTER_BETA,
    );
  });

  it('should answer null for a BETA subscription when the beta has no end date', () => {
    enableBilling({ betaEndDate: null });

    expect(nextFounderEligibleUntil({ tier: BETA, founderPricing: false, founderEligibleUntil: null }, NOW)).toBeNull();
  });

  it('should keep the latest of the stored window and the new countdown', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const storedLater = new Date(graceAfterNow.getTime() + 5 * DAY_MS);
    const subscription = { tier: PRO, founderPricing: true, founderEligibleUntil: storedLater };

    expect(nextFounderEligibleUntil(subscription, NOW)).toEqual(storedLater);
  });

  it('should keep a stored window for a FREE row that is downgraded again', () => {
    enableBilling({ betaEndDate: BETA_END_DATE });
    const stored = new Date(NOW.getTime() + 3 * DAY_MS);

    expect(nextFounderEligibleUntil({ tier: FREE, founderPricing: false, founderEligibleUntil: stored }, NOW)).toEqual(stored);
  });
});
