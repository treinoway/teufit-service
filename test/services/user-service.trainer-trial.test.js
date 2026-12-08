import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', () => {
  const prisma = {
    user: { findUnique: vi.fn(), update: vi.fn() },
    userPreferences: { upsert: vi.fn() },
    trainer: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
    platformSubscription: { create: vi.fn(), findUnique: vi.fn() },
    $transaction: vi.fn(),
  };
  return { prisma };
});

vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerWelcomeEmail: vi.fn() },
}));
vi.mock('../../src/services/trainer-example-routine-service.js', () => ({
  seedExampleRoutine: vi.fn(),
}));
vi.mock('../../src/services/address-service.js', () => ({ getAddressByPostalCode: vi.fn() }));
vi.mock('../../src/services/trainer-onboarding-service.js', () => ({
  maybeMarkProfileComplete: vi.fn(),
}));

import { prisma } from '../../src/db.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { Roles } from '../../src/constants/roles.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import {
  DAY_MS,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const USER_ID = 'user-trial-1';
const TRAINER_ID = 'trainer-trial-1';
const NOW = new Date('2027-01-10T15:00:00.000Z');
const SHORTER_TRIAL_DAYS = 7;

// Returns the data of the only PlatformSubscription the service created.
function createdSubscription() {
  expect(prisma.platformSubscription.create).toHaveBeenCalledOnce();
  return prisma.platformSubscription.create.mock.calls[0][0].data;
}

describe('setActiveProfileToTrainer subscription of a new trainer', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    prisma.$transaction.mockImplementation(async (work) => work(prisma));
    prisma.user.findUnique.mockResolvedValue({ roles: [Roles.STUDENT], email: 'new.trainer@example.com', firstName: 'Bia' });
    prisma.user.update.mockResolvedValue({ id: USER_ID });
    prisma.userPreferences.upsert.mockResolvedValue({ userId: USER_ID, activeProfile: Roles.TRAINER });
    prisma.trainer.findFirst.mockResolvedValue(null);
    prisma.trainer.create.mockResolvedValue({ id: TRAINER_ID });
    prisma.platformSubscription.create.mockResolvedValue({});
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('with PLATFORM_BILLING_ENABLED on', () => {
    beforeEach(() => {
      enableBilling();
    });

    it('should create a DIAMOND subscription in TRIALING, not BETA', async () => {
      await setActiveProfileToTrainer(USER_ID);

      expect(createdSubscription()).toMatchObject({
        trainerId: TRAINER_ID,
        tier: PLATFORM_PLAN_TIERS.DIAMOND,
        status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING,
      });
    });

    it('should end the trial 14 days from now', async () => {
      await setActiveProfileToTrainer(USER_ID);

      expect(createdSubscription().trialEndsAt.getTime()).toBe(NOW.getTime() + TRIAL_DAYS * DAY_MS);
    });

    it('should follow the configured trial length', async () => {
      enableBilling({ trialDays: SHORTER_TRIAL_DAYS });

      await setActiveProfileToTrainer(USER_ID);

      expect(createdSubscription().trialEndsAt.getTime()).toBe(NOW.getTime() + SHORTER_TRIAL_DAYS * DAY_MS);
    });

    it('should not start a trial for a user who already has a Trainer row', async () => {
      prisma.trainer.findFirst.mockResolvedValue({ id: TRAINER_ID });

      await setActiveProfileToTrainer(USER_ID);

      expect(prisma.platformSubscription.create).not.toHaveBeenCalled();
    });
  });

  describe('with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
    });

    it('should keep granting an ACTIVE BETA subscription', async () => {
      await setActiveProfileToTrainer(USER_ID);

      expect(createdSubscription()).toMatchObject({
        trainerId: TRAINER_ID,
        tier: PLATFORM_PLAN_TIERS.BETA,
        status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      });
    });

    it('should not set a trial end', async () => {
      await setActiveProfileToTrainer(USER_ID);

      expect(createdSubscription().trialEndsAt ?? null).toBeNull();
    });
  });
});
