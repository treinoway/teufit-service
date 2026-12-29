import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import { PORTAL_URL_PATH, restoreStripeConfig, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];

describe('platform plan billing routes with no Stripe key configured (criterion 1)', () => {
  let app;
  let world;

  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (method, url, userId, payload) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });

  beforeAll(async () => {
    useStripeConfig({ secretKey: undefined, webhookSecret: undefined });
    app = await setupApp({ logger: false });
    await app.ready();
    world = hoisted.world;
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    for (const model of MODELS) await world.prisma[model].deleteMany();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should boot and decorate the app with no Stripe client', () => {
    expect(app.hasDecorator('stripe')).toBe(true);
    expect(app.stripe).toBeNull();
  });

  it('should answer the checkout 404 as with billing off, leaving the plan alone', async () => {
    const trainer = seedTrainer(world, { subscription: { tier: FREE } });

    const res = await call('POST', '/trainer/platform-plan/checkout', trainer.userId, { tier: PRO, billingCycle: ASAAS_CYCLES.MONTHLY });

    expect(res.statusCode).toBe(404);
    expect(world.row('platformSubscription', { trainerId: trainer.trainerId })).toMatchObject({ tier: FREE, checkoutPendingSince: null });
  });

  it('should answer the portal 404 as with billing off', async () => {
    const trainer = seedTrainer(world, { subscription: { tier: PRO, stripeCustomerId: 'cus_without_key' } });

    const res = await call('POST', PORTAL_URL_PATH, trainer.userId);

    expect(res.statusCode).toBe(404);
  });
});
