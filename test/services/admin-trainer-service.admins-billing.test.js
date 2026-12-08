import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { NO_UPGRADE_TO_UNDO, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { LIST_PRICES, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';

const { STARTER, PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const UPGRADE_PAYMENT_ID = 'pay_admins_grant_upgrade';
const UPGRADED_PLAN = Object.freeze({
  tier: PRO,
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  upgradedFromTier: STARTER,
  upgradedFromPrice: LIST_PRICES.STARTER.monthly,
  upgradePaymentIds: [UPGRADE_PAYMENT_ID],
});
const KEPT_UPGRADE_MEMORY = Object.freeze({
  upgradedFromTier: STARTER,
  upgradedFromPrice: LIST_PRICES.STARTER.monthly,
  upgradePaymentIds: [UPGRADE_PAYMENT_ID],
});

describe('setTrainerTier (admin grant) with PLATFORM_BILLING_ENABLED=admins', () => {
  let world;

  const storedSubscription = (trainerId) => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    world = createBillingWorld();
    enableBillingForAdmins();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should keep the paid-upgrade memory of a non-admin trainer, as with billing off', async () => {
    const { trainerId } = seedPlainTrainer(world, { subscription: UPGRADED_PLAN });

    await setTrainerTier(world.prisma, { trainerId, tier: PLATINUM });

    expect(storedSubscription(trainerId)).toMatchObject({ tier: PLATINUM, ...KEPT_UPGRADE_MEMORY });
  });

  it('should forget the paid upgrade of an admin trainer, as with billing on', async () => {
    const { trainerId } = seedAdminTrainer(world, { subscription: UPGRADED_PLAN });

    await setTrainerTier(world.prisma, { trainerId, tier: PLATINUM });

    expect(storedSubscription(trainerId)).toMatchObject({ tier: PLATINUM, ...NO_UPGRADE_TO_UNDO });
  });
});
