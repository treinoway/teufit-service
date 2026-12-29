import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { addBillingCycle, resolveFounderState } from '../../src/helpers/platform-billing.js';
import { buildPlatformPlanForMe, reactivateStudentsUpToCap } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_CYCLES,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  HOUR_MS,
  activeStudentIds,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const CHECKOUT_SESSION_ID = 'cs_review_helpers_1';
const STRIPE_SUBSCRIPTION_ID = 'sub_review_helpers_1';
const FREE_SLOTS = 2;

// Builds a date `days` before NOW (fractions allowed).
function daysAgo(days) {
  return new Date(NOW.getTime() - days * DAY_MS);
}

describe('addBillingCycle at the end of a month (review fixes)', () => {
  afterEach(() => {
    restoreBillingConfig();
  });

  it.each([
    ['Jan 31 + 1 month in a common year', MONTHLY, '2027-01-31T00:00:00.000Z', '2027-02-28T00:00:00.000Z'],
    ['Jan 31 + 1 month in a leap year', MONTHLY, '2028-01-31T00:00:00.000Z', '2028-02-29T00:00:00.000Z'],
    ['Jan 30 + 1 month', MONTHLY, '2027-01-30T00:00:00.000Z', '2027-02-28T00:00:00.000Z'],
    ['Mar 31 + 1 month', MONTHLY, '2027-03-31T00:00:00.000Z', '2027-04-30T00:00:00.000Z'],
    ['Feb 29 + 1 year', YEARLY, '2028-02-29T00:00:00.000Z', '2029-02-28T00:00:00.000Z'],
  ])('should clamp %s to the last day of the month', (_label, billingCycle, start, expected) => {
    expect(addBillingCycle(new Date(start), billingCycle).toISOString()).toBe(expected);
  });

  it.each([
    ['Jan 28 + 1 month', MONTHLY, '2027-01-28T00:00:00.000Z', '2027-02-28T00:00:00.000Z'],
    ['Feb 28 + 1 month', MONTHLY, '2027-02-28T00:00:00.000Z', '2027-03-28T00:00:00.000Z'],
    ['Feb 28 + 1 year into a leap year', YEARLY, '2027-02-28T00:00:00.000Z', '2028-02-28T00:00:00.000Z'],
  ])('should keep the day of the month for %s', (_label, billingCycle, start, expected) => {
    expect(addBillingCycle(new Date(start), billingCycle).toISOString()).toBe(expected);
  });
});

describe('reactivateStudentsUpToCap order (review fixes)', () => {
  let world;
  let trainerId;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    enableBilling();
    world = createBillingWorld();
    ({ trainerId } = seedTrainer(world, { subscription: { tier: FREE, status: ACTIVE } }));
    for (let index = 0; index < PLAN_LIMITS.FREE.studentCap - FREE_SLOTS; index += 1) {
      seedStudent(world, trainerId, `active-${index + 1}`, { lastWorkoutAt: daysAgo(1), createdAt: daysAgo(400) });
    }
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should reactivate the blocked students who trained most recently, not the oldest links', async () => {
    seedStudent(world, trainerId, 'old-link-stale-1', { activeOnPlan: false, lastWorkoutAt: daysAgo(90), createdAt: daysAgo(300) });
    seedStudent(world, trainerId, 'old-link-stale-2', { activeOnPlan: false, lastWorkoutAt: daysAgo(120), createdAt: daysAgo(200) });
    seedStudent(world, trainerId, 'new-link-recent-1', { activeOnPlan: false, lastWorkoutAt: daysAgo(2), createdAt: daysAgo(10) });
    seedStudent(world, trainerId, 'new-link-recent-2', { activeOnPlan: false, lastWorkoutAt: daysAgo(3), createdAt: daysAgo(5) });

    await reactivateStudentsUpToCap(world.prisma, trainerId);

    expect(activeStudentIds(world, trainerId)).toEqual(['active-1', 'new-link-recent-1', 'new-link-recent-2']);
  });

  it('should reactivate students who never trained only after every student who did', async () => {
    seedStudent(world, trainerId, 'never-trained-old-link-1', { activeOnPlan: false, lastWorkoutAt: null, createdAt: daysAgo(300) });
    seedStudent(world, trainerId, 'never-trained-old-link-2', { activeOnPlan: false, lastWorkoutAt: null, createdAt: daysAgo(200) });
    seedStudent(world, trainerId, 'trained-long-ago-1', { activeOnPlan: false, lastWorkoutAt: daysAgo(150), createdAt: daysAgo(20) });
    seedStudent(world, trainerId, 'trained-long-ago-2', { activeOnPlan: false, lastWorkoutAt: daysAgo(180), createdAt: daysAgo(10) });

    await reactivateStudentsUpToCap(world.prisma, trainerId);

    expect(activeStudentIds(world, trainerId)).toEqual(['active-1', 'trained-long-ago-1', 'trained-long-ago-2']);
  });
});

describe('founder.active while the checkout is unpaid (review fixes)', () => {
  const windowEnd = new Date(NOW.getTime() + 10 * DAY_MS);
  const pendingFounderCheckout = {
    tier: FREE,
    status: ACTIVE,
    stripeCheckoutSessionId: CHECKOUT_SESSION_ID,
    checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
    billingCycle: MONTHLY,
    priceAmount: FOUNDER_PRICES.PRO.monthly,
    founderPricing: true,
    founderEligibleUntil: windowEnd,
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should answer active false and still eligible for a founder checkout that was not paid yet', () => {
    expect(resolveFounderState(pendingFounderCheckout, NOW)).toEqual({
      eligible: true,
      active: false,
      discountPercent: FOUNDER_DISCOUNT_PERCENT,
      expiresAt: windowEnd,
    });
  });

  it('should answer active false for a BETA trainer whose first founder charge waits in a Stripe trial', () => {
    const scheduled = {
      ...pendingFounderCheckout,
      tier: BETA,
      pendingTier: PRO,
      stripeCheckoutSessionId: null,
      checkoutPendingSince: null,
      stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID,
      founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
    };

    expect(resolveFounderState(scheduled, NOW)).toEqual({
      eligible: true,
      active: false,
      discountPercent: FOUNDER_DISCOUNT_PERCENT,
      expiresAt: FOUNDER_EXPIRY_AFTER_BETA,
    });
  });

  it('should answer active true once the founder checkout is paid', () => {
    const paid = { ...pendingFounderCheckout, tier: PRO, checkoutPendingSince: null, stripeCheckoutSessionId: null, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID };

    expect(resolveFounderState(paid, NOW)).toMatchObject({ eligible: true, active: true, expiresAt: null });
  });

  it('should report founder.active false in the plan of a trainer with an unpaid founder checkout', async () => {
    const world = createBillingWorld();
    const { trainerId } = seedTrainer(world, { subscription: pendingFounderCheckout });

    const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

    expect(plan.founder).toMatchObject({ eligible: true, active: false, expiresAt: windowEnd.toISOString() });
  });
});
