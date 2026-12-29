import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { createBillingCheckout } from '../../src/services/platform-checkout-service.js';
import { changeBillingTier, previewBillingTierChange } from '../../src/services/platform-tier-change-service.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { assertStudentCap, getPlanCatalog, getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { getPlanPrice } from '../../src/helpers/platform-billing.js';
import {
  ASAAS_CYCLES,
  PLAN_LIMITS,
  PLAN_PRICES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PURCHASABLE_TIERS,
  TIER_CHANGE_KINDS,
  isPurchasableTier,
  isTierUpgrade,
} from '../../src/constants/platform-plan.js';
import { COLLABORATOR_CAP } from '../../src/constants/collaborator.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  activeStudentIds,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, seedStripePaidTrainer, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;

const PRO_LIST_PRICES = Object.freeze({ monthly: 79.9, yearly: 799 });
const PRO_FOUNDER_PRICES = Object.freeze({ monthly: 47.9, yearly: 479 });
const PRO_LIMITS = Object.freeze({
  studentCap: 50,
  aiActionsPerStudent: 5,
  aiActionsTrainerCap: null,
  branding: true,
  championships: true,
  collaboratorCap: 0,
});
const PRO_CATALOG_LIMITS = Object.freeze({ studentCap: 50, aiActionsPerStudent: 5, aiActionsTrainerCap: null });
const STARTER_LIST_PRICES = Object.freeze({ monthly: 19.9, yearly: 199 });
const DIAMOND_LIST_PRICES = Object.freeze({ monthly: 149.9, yearly: 1499 });
const DIAMOND_FOUNDER_PRICES = Object.freeze({ monthly: 89.9, yearly: 899 });
const LEGACY_PLATINUM_PRICE = 99.9;
const STUDENTS_OVER_PRO_CAP = 60;

const NOW = new Date('2027-01-10T15:00:00.000Z');
const PERIOD_START = new Date('2027-01-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-02-01T12:00:00.000Z');
const RENEWAL_DAY = '2027-02-01';

const INVALID_TIER = Object.freeze({ httpStatus: 400, error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier' });
const ALREADY_ON_TIER = Object.freeze({ httpStatus: 409, error: 'ALREADY_ON_TIER', messageCode: 'platformPlan.alreadyOnTier' });

// Captures the error a promise rejects with, or fails the test when it resolves.
async function rejectionOf(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to be refused');
}

// The error fields clients see, to compare two refusals.
function contractOf(error) {
  return { httpStatus: error.httpStatus, error: error.error, messageCode: error.messageCode };
}

describe('Pro and Platinum merge into Pro: constants', () => {
  it('should keep PLATINUM in PLATFORM_PLAN_TIERS (enum values are never removed)', () => {
    expect(PLATFORM_PLAN_TIERS.PLATINUM).toBe('PLATINUM');
  });

  it('should sell only STARTER, PRO and DIAMOND', () => {
    expect(PURCHASABLE_TIERS).toEqual([STARTER, PRO, DIAMOND]);
  });

  it('should not let PLATINUM be bought', () => {
    expect(isPurchasableTier(PLATINUM)).toBe(false);
  });

  it('should give PRO 50 students, 5 iArnold actions per student, no trainer cap, branding and championships', () => {
    expect(PLAN_LIMITS.PRO).toEqual(PRO_LIMITS);
  });

  it('should give a leftover PLATINUM row exactly the limits of PRO', () => {
    expect(PLAN_LIMITS.PLATINUM).toEqual(PLAN_LIMITS.PRO);
  });

  it('should price PRO at R$ 79,90 a month and R$ 799 a year', () => {
    expect(PLAN_PRICES.PRO).toEqual(PRO_LIST_PRICES);
  });

  it('should price a leftover PLATINUM row exactly as PRO', () => {
    expect(PLAN_PRICES.PLATINUM).toEqual(PLAN_PRICES.PRO);
  });

  it('should keep the STARTER and DIAMOND prices', () => {
    expect(PLAN_PRICES.STARTER).toEqual(STARTER_LIST_PRICES);
    expect(PLAN_PRICES.DIAMOND).toEqual(DIAMOND_LIST_PRICES);
  });

  it('should keep the FREE, STARTER and DIAMOND limits', () => {
    expect(PLAN_LIMITS.FREE).toEqual({ studentCap: 3, aiActionsPerStudent: 0, aiActionsTrainerCap: 0, branding: false, championships: false, collaboratorCap: 0 });
    expect(PLAN_LIMITS.STARTER).toEqual({ studentCap: 10, aiActionsPerStudent: 3, aiActionsTrainerCap: 20, branding: false, championships: false, collaboratorCap: 0 });
    expect(PLAN_LIMITS.DIAMOND).toEqual({
      studentCap: Infinity,
      aiActionsPerStudent: Infinity,
      aiActionsTrainerCap: 1000,
      branding: true,
      championships: true,
      collaboratorCap: COLLABORATOR_CAP,
    });
  });
});

describe('Pro and Platinum merge into Pro: founder prices (getPlanPrice)', () => {
  beforeEach(() => {
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it.each([
    [MONTHLY, PRO_LIST_PRICES.monthly, PRO_FOUNDER_PRICES.monthly],
    [YEARLY, PRO_LIST_PRICES.yearly, PRO_FOUNDER_PRICES.yearly],
  ])('should price PRO %s at the founder price, 40 percent off the list price', (billingCycle, listAmount, amount) => {
    expect(getPlanPrice(PRO, billingCycle, true)).toEqual({ listAmount, amount, founderApplied: true });
  });

  it.each([MONTHLY, YEARLY])('should price a leftover PLATINUM row %s exactly as PRO, founder or not', (billingCycle) => {
    expect(getPlanPrice(PLATINUM, billingCycle, true)).toEqual(getPlanPrice(PRO, billingCycle, true));
    expect(getPlanPrice(PLATINUM, billingCycle, false)).toEqual(getPlanPrice(PRO, billingCycle, false));
  });

  it('should keep the DIAMOND founder prices', () => {
    expect(getPlanPrice(DIAMOND, MONTHLY, true).amount).toBe(DIAMOND_FOUNDER_PRICES.monthly);
    expect(getPlanPrice(DIAMOND, YEARLY, true).amount).toBe(DIAMOND_FOUNDER_PRICES.yearly);
  });
});

describe('Pro and Platinum merge into Pro: tier ladder FREE -> STARTER -> PRO -> DIAMOND (isTierUpgrade)', () => {
  it.each([
    [FREE, STARTER, true],
    [STARTER, PRO, true],
    [PRO, DIAMOND, true],
    [DIAMOND, PRO, false],
    [PRO, STARTER, false],
    [PLATINUM, PRO, false],
    [PRO, PLATINUM, false],
    [PLATINUM, DIAMOND, true],
    [DIAMOND, PLATINUM, false],
    [STARTER, PLATINUM, true],
    [PLATINUM, STARTER, false],
  ])('should answer isTierUpgrade(%s, %s) = %s', (current, next, expected) => {
    expect(isTierUpgrade(current, next)).toBe(expected);
  });
});

describe('Pro and Platinum merge into Pro: services', () => {
  let world;
  let trainerId;
  let stripe;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedPaidPlan = (tier, overrides = {}) => {
    ({ trainerId } = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END }));
    return world.prisma.platformSubscription.updateMany({ where: { trainerId }, data: { tier, priceAmount: PRO_LIST_PRICES.monthly, ...overrides } });
  };

  const seedActiveStudents = (count) => {
    for (let index = 1; index <= count; index += 1) {
      seedStudent(world, trainerId, `student-${String(index).padStart(3, '0')}`, {
        activeOnPlan: true,
        lastWorkoutAt: new Date(NOW.getTime() - index * 60 * 1000),
      });
    }
  };

  const checkout = (tier) => createBillingCheckout(world.prisma, stripe, { trainerId, tier, billingCycle: MONTHLY });

  const change = (tier) => changeBillingTier(world.prisma, stripe, trainerId, tier);

  const preview = (tier) => previewBillingTierChange(world.prisma, stripe, trainerId, tier, NOW);

  const grant = (tier) => setTrainerTier(world.prisma, { trainerId, tier });

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const stripeWrites = () =>
    [stripe.checkout.sessions.create, stripe.subscriptions.update, stripe.subscriptions.cancel, stripe.customers.create].flatMap((spy) => spy.mock.calls);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    stripe = createStripeFake();
    useStripeConfig();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    restoreStripeConfig();
    vi.useRealTimers();
  });

  describe('GET /trainer/platform-plan/catalog (getPlanCatalog)', () => {
    it('should list STARTER, PRO and DIAMOND only, in that order', async () => {
      seedPlan({ tier: FREE });

      const catalog = await getPlanCatalog(world.prisma, trainerId);

      expect(catalog.plans.map((plan) => plan.tier)).toEqual([STARTER, PRO, DIAMOND]);
    });

    it('should offer PRO at its list prices with its new limits', async () => {
      seedPlan({ tier: FREE });

      const pro = (await getPlanCatalog(world.prisma, trainerId)).plans.find((plan) => plan.tier === PRO);

      expect(pro).toEqual({
        tier: PRO,
        founderApplied: false,
        monthly: { listAmount: PRO_LIST_PRICES.monthly, amount: PRO_LIST_PRICES.monthly },
        yearly: { listAmount: PRO_LIST_PRICES.yearly, amount: PRO_LIST_PRICES.yearly },
        limits: PRO_CATALOG_LIMITS,
      });
    });

    it('should offer PRO at the founder prices to a BETA trainer', async () => {
      seedPlan({ tier: BETA });

      const pro = (await getPlanCatalog(world.prisma, trainerId)).plans.find((plan) => plan.tier === PRO);

      expect(pro).toMatchObject({
        founderApplied: true,
        monthly: { listAmount: PRO_LIST_PRICES.monthly, amount: PRO_FOUNDER_PRICES.monthly },
        yearly: { listAmount: PRO_LIST_PRICES.yearly, amount: PRO_FOUNDER_PRICES.yearly },
      });
    });
  });

  describe('checkout of PLATINUM (createCheckout)', () => {
    it.each([
      ['on', () => enableBilling({ betaEndDate: BETA_END_DATE })],
      ['off', () => setBillingConfig({ enabled: false })],
    ])('should refuse PLATINUM with platform billing %s with 400 platformPlan.invalidTier', async (_label, configure) => {
      configure();
      seedPlan({ tier: FREE });

      await expect(checkout(PLATINUM)).rejects.toMatchObject(INVALID_TIER);
    });

    it('should refuse PLATINUM exactly as it refuses FREE, a tier that is not for sale', async () => {
      seedPlan({ tier: FREE });

      const platinumRefusal = await rejectionOf(checkout(PLATINUM));
      const freeRefusal = await rejectionOf(checkout(FREE));

      expect(contractOf(platinumRefusal)).toEqual(contractOf(freeRefusal));
    });

    it('should call Stripe for nothing and leave the row as it was', async () => {
      seedPlan({ tier: FREE });

      await checkout(PLATINUM).catch(() => {});

      expect(stripeWrites()).toEqual([]);
      expect(storedSubscription().tier).toBe(FREE);
      expect(storedSubscription().stripeCheckoutSessionId ?? null).toBeNull();
      expect(storedSubscription().checkoutPendingSince ?? null).toBeNull();
    });
  });

  describe('change of a PRO plan to PLATINUM (changeTier, previewBillingTierChange)', () => {
    beforeEach(() => seedPaidPlan(PRO));

    it('should refuse the change with 400 platformPlan.invalidTier', async () => {
      await expect(change(PLATINUM)).rejects.toMatchObject(INVALID_TIER);
    });

    it('should refuse the preview with 400 platformPlan.invalidTier', async () => {
      await expect(preview(PLATINUM)).rejects.toMatchObject(INVALID_TIER);
    });

    it('should call Stripe for nothing and keep the plan', async () => {
      await change(PLATINUM).catch(() => {});

      expect(stripeWrites()).toEqual([]);
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, priceAmount: PRO_LIST_PRICES.monthly });
    });
  });

  describe('a leftover paid PLATINUM row ranks as PRO', () => {
    beforeEach(() => seedPaidPlan(PLATINUM, { priceAmount: LEGACY_PLATINUM_PRICE }));

    it('should answer the PRO limits', async () => {
      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan.limits).toEqual(PRO_LIMITS);
    });

    it('should refuse a new student at the PRO cap of 50', async () => {
      seedActiveStudents(PRO_LIMITS.studentCap);

      await expect(assertStudentCap(world.prisma, trainerId)).rejects.toMatchObject({
        error: PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.code,
        messageCode: PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode,
      });
    });

    it('should accept a new student below the PRO cap', async () => {
      seedActiveStudents(PRO_LIMITS.studentCap - 1);

      await expect(assertStudentCap(world.prisma, trainerId)).resolves.toBeUndefined();
    });

    it('should answer a change to PRO as a change to the current tier (409 platformPlan.alreadyOnTier), not as a downgrade', async () => {
      await expect(change(PRO)).rejects.toMatchObject(ALREADY_ON_TIER);
    });

    it('should neither call Stripe nor schedule anything when asked for PRO', async () => {
      await change(PRO).catch(() => {});

      expect(stripeWrites()).toEqual([]);
      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });

    it('should answer the preview of PRO with the same 409 platformPlan.alreadyOnTier', async () => {
      await expect(preview(PRO)).rejects.toMatchObject(ALREADY_ON_TIER);
    });

    it('should preview DIAMOND as an upgrade paid today', async () => {
      await expect(preview(DIAMOND)).resolves.toMatchObject({ tier: DIAMOND, kind: TIER_CHANGE_KINDS.UPGRADE });
    });

    it('should preview STARTER as a downgrade at the renewal', async () => {
      await expect(preview(STARTER)).resolves.toMatchObject({ tier: STARTER, kind: TIER_CHANGE_KINDS.DOWNGRADE, effectiveAt: RENEWAL_DAY });
    });
  });

  describe('admin grant of PLATINUM (setTrainerTier)', () => {
    it('should store PRO and answer PRO for a FREE trainer', async () => {
      seedPlan({ tier: FREE });

      const result = await grant(PLATINUM);

      expect(result).toMatchObject({ previousTier: FREE, tier: PRO, changed: true, studentCap: PRO_LIMITS.studentCap });
      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE });
    });

    it('should change nothing for a trainer already on PRO', async () => {
      seedPlan({ tier: PRO, status: ACTIVE });

      const result = await grant(PLATINUM);

      expect(result).toMatchObject({ previousTier: PRO, tier: PRO, changed: false });
      expect(storedSubscription().tier).toBe(PRO);
    });

    it('should apply the PRO cap when it lowers a DIAMOND trainer', async () => {
      seedPlan({ tier: DIAMOND, status: ACTIVE });
      seedActiveStudents(STUDENTS_OVER_PRO_CAP);

      await grant(PLATINUM);

      expect(storedSubscription().tier).toBe(PRO);
      expect(activeStudentIds(world, trainerId)).toHaveLength(PRO_LIMITS.studentCap);
    });

    it('should store PRO for a trainer created without a subscription row', async () => {
      ({ trainerId } = seedTrainer(world, { subscription: null }));

      await grant(PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE });
    });
  });
});
