import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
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
import { restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins } from '../helpers/platform-billing-admins.js';

const USER_ID = 'user-admins-signup';
const NOW = new Date('2027-01-10T15:00:00.000Z');
const MODELS = ['user', 'trainer', 'platformSubscription', 'userPreferences'];
const { FREE } = PLATFORM_PLAN_TIERS;

describe('setActiveProfileToTrainer: first subscription with PLATFORM_BILLING_ENABLED=admins', () => {
  const seedUser = (roles) =>
    prisma.user.create({ data: { id: USER_ID, email: 'new.trainer@example.com', firstName: 'Bia', roles } });

  const firstSubscription = async () => {
    const trainer = await prisma.trainer.findUnique({ where: { userId: USER_ID } });
    return prisma.platformSubscription.findUnique({ where: { trainerId: trainer.id } });
  };

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
    enableBillingForAdmins();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each([
    ['a user who is not an admin', []],
    ['a user whose stored roles include admin', [Roles.ADMIN]],
  ])('for %s', (_label, roles) => {
    it('should create an ACTIVE FREE subscription, neither BETA nor the trial', async () => {
      await seedUser(roles);

      await setActiveProfileToTrainer(USER_ID);

      expect(await firstSubscription()).toMatchObject({ tier: FREE, status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE });
    });

    it('should not set a trial end', async () => {
      await seedUser(roles);

      await setActiveProfileToTrainer(USER_ID);

      expect((await firstSubscription()).trialEndsAt ?? null).toBeNull();
    });
  });
});
