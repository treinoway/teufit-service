import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import Stripe from 'stripe';

// Holds the in-memory billing world the mocked src/db.js serves, so the test can seed it.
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
import { STRIPE_SECRET_KEY, createStripeFake, restoreStripeConfig, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const SERVER_ERROR_LOG = 'Unhandled server error';
const STRIPE_MESSAGE = 'Received unknown parameter';

describe('POST /trainer/platform-plan/checkout log when Stripe rejects the session', () => {
  const lines = [];
  let app;
  let stripe;

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: { level: 'error', stream: { write: (line) => lines.push(line) } }, stripe });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreBillingConfig();
    restoreStripeConfig();
  });

  it('should log what Stripe rejected, without the secret key or the Stripe message', async () => {
    stripe.reset();
    enableBilling({ betaEndDate: BETA_END_DATE });
    const trainer = seedTrainer(hoisted.world, { subscription: { tier: PLATFORM_PLAN_TIERS.FREE } });
    const token = app.jwt.sign({ sub: trainer.userId, email: 'trainer.a@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    stripe.checkout.sessions.create.mockRejectedValue(
      new Stripe.errors.StripeInvalidRequestError({
        message: `${STRIPE_MESSAGE}: payment_method_types (key ${STRIPE_SECRET_KEY})`,
        code: 'parameter_unknown',
        param: 'payment_method_types',
        statusCode: 400,
        requestId: 'req_unit_1',
      }),
    );

    const res = await app.inject({
      method: 'POST',
      url: CHECKOUT_URL,
      headers: { authorization: `Bearer ${token}` },
      payload: { tier: PLATFORM_PLAN_TIERS.PRO, billingCycle: ASAAS_CYCLES.MONTHLY },
    });
    const entries = lines.map((line) => JSON.parse(line)).filter((entry) => entry.msg === SERVER_ERROR_LOG);

    expect(res.statusCode).toBe(502);
    expect(entries).toHaveLength(1);
    expect(entries[0].cause).toEqual({
      type: 'StripeInvalidRequestError',
      code: 'parameter_unknown',
      param: 'payment_method_types',
      statusCode: 400,
      requestId: 'req_unit_1',
    });
    expect(lines.join('')).not.toContain(STRIPE_SECRET_KEY);
    expect(lines.join('')).not.toContain(STRIPE_MESSAGE);
  });
});
