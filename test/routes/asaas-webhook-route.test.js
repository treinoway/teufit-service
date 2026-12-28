import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// Holds the billing world behind the mocked src/db.js and the Prisma members read since the last reset.
const hoisted = vi.hoisted(() => ({ world: null, touched: [] }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  const recording = new Proxy(hoisted.world.prisma, {
    get(target, property) {
      if (typeof property === 'string' && property !== 'then') hoisted.touched.push(property);
      return target[property];
    },
  });
  return { prisma: recording };
});

import { setupApp } from '../helpers/setup-app.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';

const ASAAS_WEBHOOK_URL = '/webhooks/asaas';
const ASAAS_TOKEN_HEADER = 'asaas-access-token';
const WRONG_TOKEN = 'not-the-asaas-secret';
const ASAAS_SUBSCRIPTION_ID = 'sub_asaas_legacy_a';
const ASAAS_PAYMENT_ID = 'pay_asaas_legacy_a';
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_FAILED = 'validation.failed';
const ACKNOWLEDGED = Object.freeze({ received: true });
const ASAAS_EVENTS = Object.freeze({
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  PAYMENT_REFUNDED: 'PAYMENT_REFUNDED',
  SUBSCRIPTION_DELETED: 'SUBSCRIPTION_DELETED',
  UNKNOWN: 'SOMETHING_ASAAS_ADDS_LATER',
});

// Builds an Asaas delivery about the legacy subscription of a trainer.
function asaasDelivery(event, trainerId) {
  return {
    event,
    payment: { id: ASAAS_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID, value: 59.9, status: 'CONFIRMED', externalReference: trainerId },
    subscription: { id: ASAAS_SUBSCRIPTION_ID, externalReference: trainerId, status: 'ACTIVE' },
  };
}

// Lists every vi.fn of a Stripe fake that was called, by its SDK path.
function calledStripeMethods(node, path = []) {
  if (vi.isMockFunction(node)) return node.mock.calls.length > 0 ? [path.join('.')] : [];
  if (node === null || typeof node !== 'object' || path.includes('state')) return [];
  return Object.entries(node).flatMap(([key, child]) => (key === 'state' ? [] : calledStripeMethods(child, [...path, key])));
}

describe('POST /webhooks/asaas (api/routes/asaas-webhook-route.js, retired: acknowledges and ignores)', () => {
  let app;
  let stripe;
  let world;
  let fetchSpy;
  let trainerId;

  const deliver = (payload, headers = {}) =>
    app.inject({ method: 'POST', url: ASAAS_WEBHOOK_URL, headers: { 'content-type': 'application/json', ...headers }, payload });

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
    await app.ready();
    world = hoisted.world;
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
    restoreBillingConfig();
  });

  beforeEach(async () => {
    await world.prisma.platformSubscription.deleteMany();
    await world.prisma.trainer.deleteMany();
    await world.prisma.user.deleteMany();
    stripe.reset();
    enableBilling();
    ({ trainerId } = seedTrainer(world, { subscription: { tier: PLATFORM_PLAN_TIERS.PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID } }));
    fetchSpy = vi.spyOn(globalThis, 'fetch');
    hoisted.touched.length = 0;
  });

  it('should answer 200 { received: true } to a payment delivery', async () => {
    const res = await deliver(asaasDelivery(ASAAS_EVENTS.PAYMENT_CONFIRMED, trainerId));

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(ACKNOWLEDGED);
  });

  it.each(Object.values(ASAAS_EVENTS))('should not reach Prisma, Stripe or the network for a %s delivery', async (event) => {
    const res = await deliver(asaasDelivery(event, trainerId));

    expect(res.statusCode).toBe(200);
    expect(hoisted.touched).toEqual([]);
    expect(calledStripeMethods(stripe)).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('should leave the trainer subscription row exactly as it was after a cancellation delivery', async () => {
    const before = world.row('platformSubscription', { trainerId });

    await deliver(asaasDelivery(ASAAS_EVENTS.SUBSCRIPTION_DELETED, trainerId));

    expect(world.row('platformSubscription', { trainerId })).toEqual(before);
  });

  it.each([
    ['without the Asaas token', {}],
    ['with a wrong Asaas token', { [ASAAS_TOKEN_HEADER]: WRONG_TOKEN }],
  ])('should answer 200 %s (no token is checked any more)', async (_label, headers) => {
    const res = await deliver(asaasDelivery(ASAAS_EVENTS.PAYMENT_REFUNDED, trainerId), headers);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(ACKNOWLEDGED);
  });

  it('should answer 400 in the unified error shape when the delivery has no event, and touch nothing', async () => {
    const { event: _event, ...withoutEvent } = asaasDelivery(ASAAS_EVENTS.PAYMENT_CONFIRMED, trainerId);

    const res = await deliver(withoutEvent);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual(
      expect.objectContaining({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED, message: expect.any(String), details: expect.anything() }),
    );
    expect(hoisted.touched).toEqual([]);
  });
});
