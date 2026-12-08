import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PAYMENT_CONFIRMED, PAYMENT_RECEIVED } = ASAAS_WEBHOOK_EVENTS;
const ORPHAN_PAYMENT_MARKER = 'platform_billing.orphan_payment';
const NOW = new Date('2027-04-20T15:00:00.000Z');
const DUE_DATE = '2027-04-20';
const PAYER_CUSTOMER_ID = 'cus_review3_orphan_payer';
const UNKNOWN_CUSTOMER_ID = 'cus_review3_orphan_unknown';
const BYSTANDER_CUSTOMER_ID = 'cus_review3_orphan_bystander';
const RELEASED_SUBSCRIPTION_ID = 'sub_review3_orphan_released';
const BYSTANDER_SUBSCRIPTION_ID = 'sub_review3_orphan_bystander';
const ORPHAN_PAYMENT_ID = 'pay_review3_orphan_1';
const BYSTANDER_PAYMENT_ID = 'pay_review3_bystander_1';
const PAID_VALUE = LIST_PRICES.PRO.monthly;

// Lists the structured entries logged at error level that carry the orphan-payment marker.
function orphanEntries(logger) {
  return logger.error.mock.calls.map(([entry]) => entry).filter((entry) => entry?.event === ORPHAN_PAYMENT_MARKER);
}

describe('asaas-webhook-service: payment confirmed for an Asaas subscription no row holds (review round 3)', () => {
  let world;
  let payer;
  let bystander;
  let httpClient;
  let logger;

  const storedSubscription = (trainerId) => world.row('platformSubscription', { trainerId });

  const deliver = (event, payment = {}) =>
    handleWebhookEvent(
      world.prisma,
      {
        event,
        payment: {
          id: ORPHAN_PAYMENT_ID,
          subscription: RELEASED_SUBSCRIPTION_ID,
          customer: PAYER_CUSTOMER_ID,
          value: PAID_VALUE,
          dueDate: DUE_DATE,
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: `tier:${PRO}:trainer:${payer.trainerId}`,
          ...payment,
        },
      },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    enableBilling();
    payer = seedTrainer(world, {
      key: 'payer',
      subscription: { tier: FREE, status: ACTIVE, asaasCustomerId: PAYER_CUSTOMER_ID, asaasSubscriptionId: null },
    });
    bystander = seedTrainer(world, {
      key: 'bystander',
      subscription: {
        tier: PLATINUM,
        status: ACTIVE,
        asaasCustomerId: BYSTANDER_CUSTOMER_ID,
        asaasSubscriptionId: BYSTANDER_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PLATINUM.monthly,
        currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY_MS),
      },
    });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each([PAYMENT_CONFIRMED, PAYMENT_RECEIVED])('%s whose customer is a trainer whose Asaas link was released', (event) => {
    it('should still acknowledge the event', async () => {
      await expect(deliver(event)).resolves.toBe(true);
    });

    it('should grant nothing to the payer', async () => {
      await deliver(event);

      expect(storedSubscription(payer.trainerId)).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
    });

    it('should leave every other trainer as it was', async () => {
      const before = storedSubscription(bystander.trainerId);

      await deliver(event);

      expect(storedSubscription(bystander.trainerId)).toEqual(before);
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliver(event);

      expect(orphanEntries(logger)).toHaveLength(1);
    });

    it('should name the Asaas payment, subscription, customer and the value in that entry', async () => {
      await deliver(event);

      const [entry = {}] = orphanEntries(logger);
      expect(Object.values(entry)).toEqual(
        expect.arrayContaining([ORPHAN_PAYMENT_ID, RELEASED_SUBSCRIPTION_ID, PAYER_CUSTOMER_ID, PAID_VALUE]),
      );
    });

    it('should carry the trainer the customer belongs to', async () => {
      await deliver(event);

      const [entry = {}] = orphanEntries(logger);
      expect(entry.trainerId).toBe(payer.trainerId);
    });

    it('should store no payment row', async () => {
      await deliver(event);

      expect(world.rows('platformSubscriptionPayment')).toHaveLength(0);
    });
  });

  describe('when the customer of the payment belongs to no trainer', () => {
    it('should log the orphan-payment entry with the ids it has', async () => {
      await deliver(PAYMENT_CONFIRMED, { customer: UNKNOWN_CUSTOMER_ID });

      const [entry = {}] = orphanEntries(logger);
      expect(Object.values(entry)).toEqual(expect.arrayContaining([ORPHAN_PAYMENT_ID, RELEASED_SUBSCRIPTION_ID, UNKNOWN_CUSTOMER_ID]));
    });

    it('should name no trainer in the entry', async () => {
      await deliver(PAYMENT_CONFIRMED, { customer: UNKNOWN_CUSTOMER_ID });

      const entries = orphanEntries(logger);
      expect(entries).toHaveLength(1);
      expect(entries[0].trainerId ?? null).toBeNull();
    });

    it('should still acknowledge the event and write nothing', async () => {
      await expect(deliver(PAYMENT_CONFIRMED, { customer: UNKNOWN_CUSTOMER_ID })).resolves.toBe(true);

      expect(world.rows('platformSubscriptionPayment')).toHaveLength(0);
      expect(storedSubscription(payer.trainerId)).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });
  });

  describe('when Asaas delivers the same orphan event twice', () => {
    it('should log the orphan-payment entry each time', async () => {
      await deliver(PAYMENT_CONFIRMED);
      await deliver(PAYMENT_CONFIRMED);

      expect(orphanEntries(logger)).toHaveLength(2);
    });

    it('should write nothing either time', async () => {
      const subscriptionsBefore = world.rows('platformSubscription');

      await deliver(PAYMENT_CONFIRMED);
      await deliver(PAYMENT_CONFIRMED);

      expect(world.rows('platformSubscriptionPayment')).toHaveLength(0);
      expect(world.rows('platformSubscription')).toEqual(subscriptionsBefore);
    });
  });

  describe('a payment of a subscription a row still holds (regression guard)', () => {
    const deliverKnown = () =>
      deliver(PAYMENT_CONFIRMED, {
        id: BYSTANDER_PAYMENT_ID,
        subscription: BYSTANDER_SUBSCRIPTION_ID,
        customer: BYSTANDER_CUSTOMER_ID,
        value: LIST_PRICES.PLATINUM.monthly,
        externalReference: `tier:${PLATINUM}:trainer:${bystander.trainerId}`,
      });

    it('should log no orphan-payment entry', async () => {
      await deliverKnown();

      expect(orphanEntries(logger)).toHaveLength(0);
    });

    it('should record the payment on that subscription', async () => {
      await deliverKnown();

      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: BYSTANDER_PAYMENT_ID })).toMatchObject({
        subscriptionId: storedSubscription(bystander.trainerId).id,
      });
    });
  });
});
