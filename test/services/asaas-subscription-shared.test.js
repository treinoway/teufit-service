import { describe, it, expect } from 'vitest';

import {
  assertHasPaidSubscription,
  buildExternalReference,
  findTrainerWithUser,
  formatDateForAsaas,
  parseTierFromExternalReference,
  requireActiveSubscription,
  throwAlreadyOnTier,
  validateTierUpgradeable,
} from '../../src/services/asaas-subscription-shared.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PURCHASABLE_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { seedTrainer } from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const TRAINER_UUID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const UNKNOWN_TRAINER_ID = 'trainer-unknown';
const ASAAS_SUBSCRIPTION_ID = 'sub_shared_1';
const INVALID_TIER = { error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier', httpStatus: 400 };
const ALREADY_ON_TIER = { error: 'ALREADY_ON_TIER', messageCode: 'platformPlan.alreadyOnTier', httpStatus: 409 };
const TRAINER_NOT_FOUND = { error: 'TRAINER_NOT_FOUND', messageCode: 'trainer.notFound', httpStatus: 404 };
const SUBSCRIPTION_NOT_FOUND = { error: 'SUBSCRIPTION_NOT_FOUND', messageCode: 'platformPlan.invalidTier', httpStatus: 404 };
const NO_PAID_SUBSCRIPTION = {
  error: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.code,
  messageCode: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.messageCode,
  httpStatus: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.status,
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

describe('validateTierUpgradeable', () => {
  it.each(PURCHASABLE_TIERS)('should accept the purchasable tier %s', (tier) => {
    expect(() => validateTierUpgradeable(tier)).not.toThrow();
  });

  it.each([
    ['FREE', FREE],
    ['BETA', BETA],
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
  it('should accept a row linked to Asaas with no pending checkout', () => {
    const subscription = { asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, checkoutPendingSince: null };

    expect(() => assertHasPaidSubscription(subscription)).not.toThrow();
  });

  it.each([
    ['has no Asaas subscription', { asaasSubscriptionId: null, checkoutPendingSince: null }],
    ['has a checkout that was never paid', { asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, checkoutPendingSince: new Date() }],
    ['has a pending marker but no Asaas subscription', { asaasSubscriptionId: null, checkoutPendingSince: new Date() }],
  ])('should throw 409 with the no-paid-subscription code when the row %s', (_label, subscription) => {
    expect(thrownBy(() => assertHasPaidSubscription(subscription))).toMatchObject({ ...NO_PAID_SUBSCRIPTION, details: {} });
  });
});

describe('findTrainerWithUser', () => {
  it('should return the trainer with the user fields Asaas needs', async () => {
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
    const { trainerId } = seedTrainer(world, { subscription: { tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID } });

    const subscription = await requireActiveSubscription(world.prisma, trainerId);

    expect(subscription).toMatchObject({ trainerId, tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
  });

  it('should throw 404 when the trainer has no subscription row', async () => {
    const world = createBillingWorld();
    const { trainerId } = seedTrainer(world, { subscription: null });

    await expect(requireActiveSubscription(world.prisma, trainerId)).rejects.toMatchObject(SUBSCRIPTION_NOT_FOUND);
  });
});

describe('formatDateForAsaas', () => {
  it.each([
    ['a day and month with two digits', new Date('2027-11-25T15:00:00.000Z'), '2027-11-25'],
    ['a day and month that need padding', new Date('2027-03-07T15:00:00.000Z'), '2027-03-07'],
    ['the first day of the year', new Date('2027-01-01T15:00:00.000Z'), '2027-01-01'],
    ['the last day of the year', new Date('2027-12-31T15:00:00.000Z'), '2027-12-31'],
    ['a leap day', new Date('2028-02-29T15:00:00.000Z'), '2028-02-29'],
    ['the last instant of a Sao Paulo day', new Date('2027-03-18T02:59:59.999Z'), '2027-03-17'],
    ['the first instant of a Sao Paulo day', new Date('2027-03-17T03:00:00.000Z'), '2027-03-17'],
  ])('should format %s as the America/Sao_Paulo YYYY-MM-DD day', (_label, date, expected) => {
    expect(formatDateForAsaas(date)).toBe(expected);
  });
});

describe('buildExternalReference', () => {
  it.each(PURCHASABLE_TIERS)('should build tier:%s:trainer:<id>', (tier) => {
    expect(buildExternalReference(tier, TRAINER_UUID)).toBe(`tier:${tier}:trainer:${TRAINER_UUID}`);
  });

  it.each(PURCHASABLE_TIERS)('should be read back by parseTierFromExternalReference for %s', (tier) => {
    expect(parseTierFromExternalReference(buildExternalReference(tier, TRAINER_UUID))).toBe(tier);
  });
});

describe('parseTierFromExternalReference', () => {
  it.each([
    [`tier:PRO:trainer:${TRAINER_UUID}`, 'PRO'],
    ['tier:STARTER:trainer:trainer-a', 'STARTER'],
    ['tier:BETA:trainer:trainer-a', 'BETA'],
    ['tier:PLATINUM:trainer:', 'PLATINUM'],
  ])('should read the tier out of %s', (reference, expected) => {
    expect(parseTierFromExternalReference(reference)).toBe(expected);
  });

  it('should not check that the tier exists (callers decide what to do with it)', () => {
    expect(parseTierFromExternalReference('tier:GOLD:trainer:trainer-a')).toBe('GOLD');
  });

  it.each([
    ['an upgrade charge reference', `upgrade:PLATINUM:trainer:${TRAINER_UUID}`],
    ['a lowercase tier', 'tier:pro:trainer:trainer-a'],
    ['a tier with digits', 'tier:PRO2:trainer:trainer-a'],
    ['a missing tier', 'tier::trainer:trainer-a'],
    ['a reference without the trainer part', 'tier:PRO'],
    ['a prefixed reference', 'x-tier:PRO:trainer:trainer-a'],
    ['free text', 'some other reference'],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ])('should answer null for %s', (_label, reference) => {
    expect(parseTierFromExternalReference(reference)).toBeNull();
  });
});

describe('throwAlreadyOnTier', () => {
  it('should throw 409 platformPlan.alreadyOnTier', () => {
    expect(thrownBy(() => throwAlreadyOnTier())).toMatchObject(ALREADY_ON_TIER);
  });
});
