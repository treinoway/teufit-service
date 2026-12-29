import { describe, it, expect } from 'vitest';

import {
  assertHasPaidSubscription,
  assertStripeSubscription,
  ensureSubscriptionRow,
  findTrainerWithUser,
  formatBusinessDay,
  hasPaidSubscription,
  planChangedConflict,
  requireActiveSubscription,
  throwAlreadyOnTier,
  validateTierUpgradeable,
} from '../../src/services/platform-plan-shared.js';
import {
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  PURCHASABLE_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { seedTrainer } from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA, PLATINUM } = PLATFORM_PLAN_TIERS;
const UNKNOWN_TRAINER_ID = 'trainer-unknown';
const STRIPE_SUBSCRIPTION_ID = 'sub_shared_stripe';
const LEGACY_ASAAS_SUBSCRIPTION_ID = 'sub_shared_asaas';
const INVALID_TIER = { error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier', httpStatus: 400 };
const ALREADY_ON_TIER = { error: 'ALREADY_ON_TIER', messageCode: 'platformPlan.alreadyOnTier', httpStatus: 409 };
const TRAINER_NOT_FOUND = { error: 'TRAINER_NOT_FOUND', messageCode: 'trainer.notFound', httpStatus: 404 };
const SUBSCRIPTION_NOT_FOUND = { error: 'SUBSCRIPTION_NOT_FOUND', messageCode: 'platformPlan.invalidTier', httpStatus: 404 };
const NO_PAID_SUBSCRIPTION = {
  error: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.code,
  messageCode: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.messageCode,
  httpStatus: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.status,
};
const CHECKOUT_CONFLICT = {
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.messageCode,
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT.status,
};

// Runs a function that is expected to throw and returns what it threw.
function thrownBy(work) {
  try {
    work();
  } catch (error) {
    return error;
  }
  return null;
}

describe('platform-plan-shared', () => {
  describe('validateTierUpgradeable', () => {
    it.each(PURCHASABLE_TIERS)('should accept the purchasable tier %s', (tier) => {
      expect(() => validateTierUpgradeable(tier)).not.toThrow();
    });

    it.each([
      ['FREE', FREE],
      ['BETA', BETA],
      ['the retired PLATINUM', PLATINUM],
      ['an unknown tier', 'GOLD'],
      ['a lowercase tier', 'pro'],
      ['an empty string', ''],
      ['null', null],
      ['undefined', undefined],
    ])('should throw 400 invalidTier for %s', (_label, tier) => {
      expect(thrownBy(() => validateTierUpgradeable(tier))).toMatchObject(INVALID_TIER);
    });
  });

  describe('assertHasPaidSubscription', () => {
    it.each([
      ['a Stripe subscription', { stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: null }],
      ['a legacy Asaas subscription', { asaasSubscriptionId: LEGACY_ASAAS_SUBSCRIPTION_ID, checkoutPendingSince: null }],
    ])('should accept a row linked to %s with no pending checkout', (_label, subscription) => {
      expect(() => assertHasPaidSubscription(subscription)).not.toThrow();
    });

    it.each([
      ['has no provider subscription', { stripeSubscriptionId: null, asaasSubscriptionId: null, checkoutPendingSince: null }],
      ['has a checkout that was never paid', { stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: new Date() }],
      ['has a pending marker but no provider subscription', { stripeSubscriptionId: null, checkoutPendingSince: new Date() }],
    ])('should throw 409 with the no-paid-subscription code when the row %s', (_label, subscription) => {
      expect(thrownBy(() => assertHasPaidSubscription(subscription))).toMatchObject({ ...NO_PAID_SUBSCRIPTION, details: {} });
    });
  });

  describe('assertStripeSubscription', () => {
    it('should accept a row billed through Stripe', () => {
      expect(() => assertStripeSubscription({ stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID })).not.toThrow();
    });

    it('should throw 409 no-paid-subscription for a row still billed through Asaas, which can no longer be managed', () => {
      const legacy = { stripeSubscriptionId: null, asaasSubscriptionId: LEGACY_ASAAS_SUBSCRIPTION_ID };

      expect(thrownBy(() => assertStripeSubscription(legacy))).toMatchObject(NO_PAID_SUBSCRIPTION);
    });
  });

  describe('hasPaidSubscription', () => {
    it('should be true for a paid tier linked to Stripe with its checkout closed', () => {
      expect(hasPaidSubscription({ tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: null })).toBe(true);
    });

    it('should be true for a BETA row whose bought tier waits for the paid period (no second checkout)', () => {
      const betaWithBoughtPlan = { tier: BETA, pendingTier: DIAMOND, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: null };

      expect(hasPaidSubscription(betaWithBoughtPlan)).toBe(true);
    });

    it.each([
      ['an open checkout', { tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: new Date() }],
      ['no provider link', { tier: PRO, stripeSubscriptionId: null, asaasSubscriptionId: null, checkoutPendingSince: null }],
      ['a FREE row still pointing at an old subscription', { tier: FREE, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: null }],
      ['a BETA row with no bought tier', { tier: BETA, pendingTier: null, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, checkoutPendingSince: null }],
    ])('should be false for %s', (_label, subscription) => {
      expect(hasPaidSubscription(subscription)).toBe(false);
    });
  });

  describe('findTrainerWithUser', () => {
    it('should return the trainer with the user fields the payment provider needs', async () => {
      const world = createBillingWorld();
      const { trainerId, userId, email } = seedTrainer(world, { user: { firstName: 'Bia', lastName: 'Souza' } });

      const trainer = await findTrainerWithUser(world.prisma, trainerId);

      expect(trainer).toMatchObject({ id: trainerId, userId });
      expect(trainer.user).toEqual({ firstName: 'Bia', lastName: 'Souza', email });
    });

    it('should throw 404 trainer.notFound for an unknown trainer', async () => {
      const world = createBillingWorld();

      await expect(findTrainerWithUser(world.prisma, UNKNOWN_TRAINER_ID)).rejects.toMatchObject(TRAINER_NOT_FOUND);
    });
  });

  describe('requireActiveSubscription', () => {
    it('should return the subscription row of the trainer', async () => {
      const world = createBillingWorld();
      const { trainerId } = seedTrainer(world, { subscription: { tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID } });

      const subscription = await requireActiveSubscription(world.prisma, trainerId);

      expect(subscription).toMatchObject({ trainerId, tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID });
    });

    it('should throw 404 when the trainer has no subscription row', async () => {
      const world = createBillingWorld();
      const { trainerId } = seedTrainer(world, { subscription: null });

      await expect(requireActiveSubscription(world.prisma, trainerId)).rejects.toMatchObject(SUBSCRIPTION_NOT_FOUND);
    });
  });

  describe('ensureSubscriptionRow', () => {
    it('should create the FREE and ACTIVE row a trainer without a subscription starts from', async () => {
      const world = createBillingWorld();
      const { trainerId } = seedTrainer(world, { subscription: null });

      await ensureSubscriptionRow(world.prisma, trainerId);

      expect(world.rows('platformSubscription', { trainerId })).toEqual([
        expect.objectContaining({ trainerId, tier: FREE, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE }),
      ]);
    });

    it('should return the existing row untouched', async () => {
      const world = createBillingWorld();
      const { trainerId } = seedTrainer(world, { subscription: { tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID } });

      const subscription = await ensureSubscriptionRow(world.prisma, trainerId);

      expect(subscription).toMatchObject({ tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID });
      expect(world.rows('platformSubscription', { trainerId })).toHaveLength(1);
    });
  });

  describe('formatBusinessDay', () => {
    it.each([
      ['a day and month with two digits', new Date('2027-11-25T15:00:00.000Z'), '2027-11-25'],
      ['a day and month that need padding', new Date('2027-03-07T15:00:00.000Z'), '2027-03-07'],
      ['the first day of the year', new Date('2027-01-01T15:00:00.000Z'), '2027-01-01'],
      ['the last day of the year', new Date('2027-12-31T15:00:00.000Z'), '2027-12-31'],
      ['a leap day', new Date('2028-02-29T15:00:00.000Z'), '2028-02-29'],
      ['the last instant of a Sao Paulo day', new Date('2027-03-18T02:59:59.999Z'), '2027-03-17'],
      ['the first instant of a Sao Paulo day', new Date('2027-03-17T03:00:00.000Z'), '2027-03-17'],
    ])('should format %s as the America/Sao_Paulo YYYY-MM-DD day', (_label, date, expected) => {
      expect(formatBusinessDay(date)).toBe(expected);
    });
  });

  describe('throwAlreadyOnTier', () => {
    it('should throw 409 platformPlan.alreadyOnTier', () => {
      expect(thrownBy(() => throwAlreadyOnTier())).toMatchObject(ALREADY_ON_TIER);
    });
  });

  describe('planChangedConflict', () => {
    it('should build the 409 resource.conflict of a plan another request changed', () => {
      expect(planChangedConflict()).toMatchObject(CHECKOUT_CONFLICT);
    });
  });
});
