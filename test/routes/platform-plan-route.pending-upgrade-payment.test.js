import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import { getPlatformPlanSchema } from '../../api/schemas/platform-plan-route.schema.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_BILLING_REASONS,
  createStripeFake,
  hostedInvoiceUrlOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  stripeApiError,
  stripeInvoice,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const PLAN_URL = '/trainer/platform-plan';
const FIELD = 'pendingUpgradePayment';
const INVOICE_ID = 'in_open_upgrade';
const EXPIRES_AT_UNIX = 1798652609;
const PERIOD_START = new Date('2026-12-10T15:00:00.000Z');
const PERIOD_END = new Date(PERIOD_START.getTime() + 30 * DAY_MS);
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'aiMessageEvent'];

describe(`GET /trainer/platform-plan: ${FIELD}`, () => {
  let app;
  let appWithoutStripe;
  let stripe;
  let world;

  const getPlan = (userId, server = app) => {
    const token = server.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    return server.inject({ method: 'GET', url: PLAN_URL, headers: { authorization: `Bearer ${token}` } });
  };
  const seedPendingUpgrade = () => {
    const paid = seedStripePaidTrainer(world, stripe, {
      tier: PRO,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      subscription: { pendingTier: DIAMOND, stripePendingInvoiceId: INVOICE_ID },
    });
    Object.assign(stripe.state.subscriptions.get(paid.stripeSubscriptionId), {
      latest_invoice: INVOICE_ID,
      pending_update: { expires_at: EXPIRES_AT_UNIX, subscription_items: [] },
    });
    stripe.state.invoices.set(
      INVOICE_ID,
      stripeInvoice({
        id: INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: DIAMOND,
        amount: 6000,
        status: 'open',
        billingReason: STRIPE_BILLING_REASONS.UPDATE,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
      }),
    );
    return paid;
  };

  beforeAll(async () => {
    useStripeConfig({ secretKey: undefined, webhookSecret: undefined });
    appWithoutStripe = await setupApp({ logger: false });
    await appWithoutStripe.ready();
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
    await app.ready();
    world = hoisted.world;
  });

  afterAll(async () => {
    if (app) await app.close();
    if (appWithoutStripe) await appWithoutStripe.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    for (const model of MODELS) await world.prisma[model].deleteMany();
    stripe.reset();
    useIncludablePayments(stripe);
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should carry the amount, the invoice page and the expiry of the open upgrade invoice', async () => {
    const paid = seedPendingUpgrade();

    const res = await getPlan(paid.userId);

    expect(res.statusCode).toBe(200);
    expect(res.json()[FIELD]).toEqual({ amount: 60, invoiceUrl: hostedInvoiceUrlOf(INVOICE_ID), expiresAt: new Date(EXPIRES_AT_UNIX * 1000).toISOString() });
  });

  it.each([
    ['a FREE plan', { tier: FREE }],
    ['no subscription row', null],
  ])('should be present as null, without calling Stripe, for a trainer with %s', async (_label, subscription) => {
    const trainer = seedTrainer(world, { subscription });

    const res = await getPlan(trainer.userId);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty(FIELD, null);
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it('should be null with the rest of the plan answered 200 when Stripe fails', async () => {
    const paid = seedPendingUpgrade();
    stripe.subscriptions.retrieve.mockRejectedValue(stripeApiError());

    const res = await getPlan(paid.userId);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ tier: PRO, [FIELD]: null });
  });

  it('should be null when no Stripe key is configured', async () => {
    const paid = seedPendingUpgrade();

    const res = await getPlan(paid.userId, appWithoutStripe);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toHaveProperty(FIELD, null);
  });

  it('should be declared as a described nullable object in the response schema', () => {
    expect(getPlatformPlanSchema.response[200].properties[FIELD]).toMatchObject({
      type: 'object',
      nullable: true,
      description: expect.any(String),
      properties: {
        amount: { type: 'number' },
        invoiceUrl: { type: 'string', nullable: true },
        expiresAt: { type: 'string', nullable: true },
      },
    });
  });

  it('should not be part of /me.platformPlan', async () => {
    const paid = seedPendingUpgrade();

    await expect(buildPlatformPlanForMe(world.prisma, paid.trainerId)).resolves.not.toHaveProperty(FIELD);
  });
});
