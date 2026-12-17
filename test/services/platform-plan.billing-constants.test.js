import { describe, it, expect } from 'vitest';
import config from '../../config/index.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import {
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLAN_PRICES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_PLAN_TIER_ORDER,
  PURCHASABLE_TIERS,
  isPurchasableTier,
  isTierUpgrade,
} from '../../src/constants/platform-plan.js';
import {
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_GRACE_DAYS,
  LIST_PRICES,
  TRIAL_DAYS,
} from '../helpers/platform-billing-fixtures.js';

const STARTER = 'STARTER';
const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const STARTER_STUDENT_CAP = 10;
const STARTER_AI_ACTIONS_PER_STUDENT = 3;
const STARTER_AI_ACTIONS_TRAINER_CAP = 20;
const FREE_STUDENT_CAP = 3;
const PRO_STUDENT_CAP = 30;
const PLATINUM_STUDENT_CAP = 100;
const BAD_REQUEST = 400;
const CONFLICT = 409;
const NEW_MESSAGE_CODES = [
  'platformPlan.checkoutAlreadyActive',
  'platformPlan.invalidTaxId',
  'platformPlan.activeStudentsOverCap',
];
const LOCALE_FILES = [
  ['pt-BR', ptBR],
  ['en-US', enUS],
];

describe('STARTER tier constants', () => {
  it('should expose STARTER in PLATFORM_PLAN_TIERS', () => {
    expect(PLATFORM_PLAN_TIERS.STARTER).toBe(STARTER);
  });

  it('should order the tiers FREE < STARTER < PRO < PLATINUM < DIAMOND < BETA', () => {
    expect(PLATFORM_PLAN_TIER_ORDER).toEqual([FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA]);
  });

  it('should make STARTER purchasable, listed before PRO', () => {
    expect(PURCHASABLE_TIERS).toEqual([STARTER, PRO, PLATINUM, DIAMOND]);
    expect(isPurchasableTier(STARTER)).toBe(true);
  });

  it('should give STARTER 10 students, its own iArnold caps and no branding or championships', () => {
    expect(PLAN_LIMITS.STARTER).toEqual({
      studentCap: STARTER_STUDENT_CAP,
      aiActionsPerStudent: STARTER_AI_ACTIONS_PER_STUDENT,
      aiActionsTrainerCap: STARTER_AI_ACTIONS_TRAINER_CAP,
      branding: false,
      championships: false,
      collaboratorCap: 0,
    });
  });

  it.each([
    [FREE, STARTER, true],
    [STARTER, PRO, true],
    [STARTER, FREE, false],
    [PRO, STARTER, false],
    [STARTER, BETA, true],
  ])('should answer isTierUpgrade(%s, %s) = %s', (current, next, expected) => {
    expect(isTierUpgrade(current, next)).toBe(expected);
  });
});

describe('plan limits after the pricing review', () => {
  it('should keep FREE at 3 active students', () => {
    expect(PLAN_LIMITS.FREE.studentCap).toBe(FREE_STUDENT_CAP);
  });

  it('should raise PRO to 30 active students', () => {
    expect(PLAN_LIMITS.PRO.studentCap).toBe(PRO_STUDENT_CAP);
  });

  it('should raise PLATINUM to 100 active students', () => {
    expect(PLAN_LIMITS.PLATINUM.studentCap).toBe(PLATINUM_STUDENT_CAP);
  });

  it('should keep DIAMOND unlimited', () => {
    expect(PLAN_LIMITS.DIAMOND.studentCap).toBe(Infinity);
  });

  it('should keep the existing iArnold caps of PRO, PLATINUM and DIAMOND', () => {
    expect(PLAN_LIMITS.PRO).toMatchObject({ aiActionsPerStudent: 3, aiActionsTrainerCap: null });
    expect(PLAN_LIMITS.PLATINUM).toMatchObject({ aiActionsPerStudent: 3, aiActionsTrainerCap: null });
    expect(PLAN_LIMITS.DIAMOND).toMatchObject({ aiActionsPerStudent: Infinity, aiActionsTrainerCap: 1000 });
  });
});

describe('PLAN_PRICES after the pricing review', () => {
  it.each(Object.entries(LIST_PRICES))('should price %s at its list monthly and yearly amounts', (tier, prices) => {
    expect(PLAN_PRICES[tier]).toEqual(prices);
  });

  it('should not price FREE or BETA', () => {
    expect(PLAN_PRICES).not.toHaveProperty(FREE);
    expect(PLAN_PRICES).not.toHaveProperty(BETA);
  });
});

describe('new platform plan error definitions', () => {
  it('should define the checkout-already-active conflict', () => {
    expect(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE).toMatchObject({
      messageCode: 'platformPlan.checkoutAlreadyActive',
      status: CONFLICT,
    });
  });

  it('should define the invalid tax id error', () => {
    expect(PLATFORM_PLAN_ERRORS.INVALID_TAX_ID).toMatchObject({
      messageCode: 'platformPlan.invalidTaxId',
      status: BAD_REQUEST,
    });
  });

  it('should define the active-students-over-cap error', () => {
    expect(PLATFORM_PLAN_ERRORS.ACTIVE_STUDENTS_OVER_CAP).toMatchObject({
      messageCode: 'platformPlan.activeStudentsOverCap',
      status: BAD_REQUEST,
    });
  });

  it('should keep the existing student cap messageCode untouched', () => {
    expect(PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode).toBe('platformPlan.studentCapExceeded');
  });
});

describe.each(LOCALE_FILES)('translations of the new messageCodes in %s', (_locale, messages) => {
  it.each(NEW_MESSAGE_CODES)('should have its own text for %s', (messageCode) => {
    expect(messages.errors[messageCode]).toEqual(expect.any(String));
    expect(messages.errors[messageCode].trim()).not.toBe('');
  });
});

describe('new Asaas webhook event names', () => {
  it('should name the subscription inactivation event', () => {
    expect(ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_INACTIVATED).toEqual(expect.any(String));
  });

  it('should name the chargeback event', () => {
    expect(ASAAS_WEBHOOK_EVENTS.PAYMENT_CHARGEBACK_REQUESTED).toEqual(expect.any(String));
  });
});

describe('config.platformBilling defaults', () => {
  it('should ship with billing disabled', () => {
    expect(config.platformBilling.enabled).toBe(false);
  });

  it('should default the trial to 14 days', () => {
    expect(config.platformBilling.trialDays).toBe(TRIAL_DAYS);
  });

  it('should default the founder discount to 40 percent', () => {
    expect(config.platformBilling.founderDiscountPercent).toBe(FOUNDER_DISCOUNT_PERCENT);
  });

  it('should default the founder grace to 30 days', () => {
    expect(config.platformBilling.founderGraceDays).toBe(FOUNDER_GRACE_DAYS);
  });

  it('should leave the beta end date unset when BETA_END_DATE is not configured', () => {
    expect(config.platformBilling.betaEndDate ?? null).toBeNull();
  });
});
