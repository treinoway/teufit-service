import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/config/email-handler.js', () => ({ default: { sendTrainerWelcomeEmail: vi.fn() } }));
vi.mock('../../src/services/trainer-example-routine-service.js', () => ({ seedExampleRoutine: vi.fn() }));

import { prisma } from '../../src/db.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { resolveFounderState } from '../../src/helpers/platform-billing.js';
import { Roles } from '../../src/constants/roles.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import {
  DAY_MS,
  FOUNDER_DISCOUNT_PERCENT,
  LIST_PRICES,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins } from '../helpers/platform-billing-admins.js';

const { FREE, STARTER } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const DEADLINE = new Date(NOW.getTime() + 20 * DAY_MS);
const DEADLINE_ISO = DEADLINE.toISOString();
const USER_ID = 'user-founder-signup';
const EXISTING_TRAINER_ID = 'trainer-founder-signup-existing';
const MODELS = ['user', 'trainer', 'platformSubscription', 'trainerStudent', 'userPreferences'];
const NO_OFFER = Object.freeze({ eligible: false, active: false, discountPercent: FOUNDER_DISCOUNT_PERCENT, expiresAt: null });

const BILLING_MODES = [
  ['on', (overrides) => enableBilling(overrides)],
  ['off', (overrides) => setBillingConfig({ enabled: false, ...overrides })],
  ['admins', (overrides) => enableBillingForAdmins(overrides)],
];

// Seeds the user who becomes a trainer, with the given stored roles.
function seedUser(roles = []) {
  return prisma.user.create({ data: { id: USER_ID, email: 'founder.signup@example.com', firstName: 'Bia', roles } });
}

// Reads the only platform subscription row of the trainer that belongs to the user.
async function onlySubscription() {
  const trainer = await prisma.trainer.findUnique({ where: { userId: USER_ID } });
  const rows = await prisma.platformSubscription.findMany({ where: { trainerId: trainer.id } });
  expect(rows).toHaveLength(1);
  return rows[0];
}

// Signs the user up as a trainer and answers the subscription row it got.
async function signUpTrainer() {
  await seedUser();
  await setActiveProfileToTrainer(USER_ID);
  return onlySubscription();
}

describe('founder offer for trainers who sign up before the deadline (user-service setActiveProfileToTrainer)', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(BILLING_MODES)('with PLATFORM_BILLING_ENABLED %s', (_mode, applyBillingMode) => {
    it.each([
      ['20 days ahead', DEADLINE],
      ['one millisecond ahead', new Date(NOW.getTime() + 1)],
    ])('should store the deadline as founderEligibleUntil when it is %s', async (_label, deadline) => {
      applyBillingMode({ founderSignupEndDate: deadline.toISOString() });

      expect((await signUpTrainer()).founderEligibleUntil).toEqual(deadline);
    });

    it.each([
      ['exactly now', NOW.toISOString()],
      ['past', new Date(NOW.getTime() - DAY_MS).toISOString()],
      ['unset', null],
      ['invalid', 'not-a-date'],
    ])('should store no founder window when the deadline is %s', async (_label, founderSignupEndDate) => {
      applyBillingMode({ founderSignupEndDate });

      expect((await signUpTrainer()).founderEligibleUntil).toBeNull();
    });

    it('should still start on ACTIVE FREE with no trial, cycle, price or founder pricing', async () => {
      applyBillingMode({ founderSignupEndDate: DEADLINE_ISO });

      expect(await signUpTrainer()).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        trialEndsAt: null,
        billingCycle: null,
        priceAmount: null,
        founderPricing: false,
        pendingTier: null,
      });
    });

    it('should leave the row of an existing trainer untouched when become-trainer is called again', async () => {
      applyBillingMode({ founderSignupEndDate: DEADLINE_ISO });
      await seedUser([Roles.TRAINER]);
      await prisma.trainer.create({ data: { id: EXISTING_TRAINER_ID, userId: USER_ID } });
      await prisma.platformSubscription.create({ data: { trainerId: EXISTING_TRAINER_ID, tier: FREE, status: ACTIVE } });
      const before = { ...(await onlySubscription()) };

      await setActiveProfileToTrainer(USER_ID);

      expect(await onlySubscription()).toEqual(before);
    });
  });

  describe('founder state after the signup', () => {
    beforeEach(() => {
      enableBilling({ founderSignupEndDate: DEADLINE_ISO });
    });

    it('should be eligible until the deadline, and no longer from the deadline on', async () => {
      const subscription = await signUpTrainer();

      expect(resolveFounderState(subscription, new Date(DEADLINE.getTime() - 1))).toEqual({
        eligible: true,
        active: false,
        discountPercent: FOUNDER_DISCOUNT_PERCENT,
        expiresAt: DEADLINE,
      });
      expect(resolveFounderState(subscription, DEADLINE)).toEqual(NO_OFFER);
    });

    it('should not be eligible once a first subscription (a paid STARTER) has started inside the window', async () => {
      const subscription = await signUpTrainer();
      const paidStarter = {
        ...subscription,
        tier: STARTER,
        status: ACTIVE,
        billingCycle: ASAAS_CYCLES.MONTHLY,
        priceAmount: LIST_PRICES.STARTER.monthly,
        stripeSubscriptionId: 'sub_founder_signup',
      };

      expect(paidStarter.founderEligibleUntil).toEqual(DEADLINE);
      expect(resolveFounderState(paidStarter, NOW)).toEqual(NO_OFFER);
    });
  });
});
