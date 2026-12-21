import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, LIST_PRICES, createLogger, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const FIRST_DUE_DATE = '2027-03-10';
const ONE_YEAR_LATER = '2028-03-10';
const ONE_MONTH_LATER = '2027-04-10';
const CURRENT_DUE_DATE = new Date(NOW.getTime() - 5 * DAY_MS);
const TRAINER_KINDS = [
  ['an admin trainer', seedAdminTrainer, 'admin'],
  ['a trainer who is not an admin', seedPlainTrainer, 'plain'],
];

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

describe('Asaas webhook with PLATFORM_BILLING_ENABLED=admins', () => {
  let world;
  let logger;

  const deliver = (event) => handleWebhookEvent(world.prisma, event, logger);

  const storedSubscription = (trainerId) => world.row('platformSubscription', { trainerId });

  const asaasSubscriptionIdOf = (key) => `sub_admins_webhook_${key}`;

  const seedPlanFor = (seed, key, subscription) => {
    const seeded = seed(world, { subscription: { asaasSubscriptionId: asaasSubscriptionIdOf(key), ...subscription } });
    return { ...seeded, subscriptionId: storedSubscription(seeded.trainerId).id };
  };

  const seedPayment = (subscriptionId, asaasPaymentId, status) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId,
      asaasPaymentId,
      amount: LIST_PRICES.PRO.monthly,
      billingType: ASAAS_BILLING_TYPES.PIX,
      status,
      dueDate: CURRENT_DUE_DATE,
      paidAt: status === ASAAS_PAYMENT_STATUSES.CONFIRMED ? CURRENT_DUE_DATE : null,
      createdAt: CURRENT_DUE_DATE,
    });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    logger = createLogger();
    enableBillingForAdmins();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('PAYMENT_CONFIRMED of a YEARLY checkout', () => {
    const confirmCheckout = (key, trainerId) =>
      deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: {
          id: `pay_admins_first_${key}`,
          subscription: asaasSubscriptionIdOf(key),
          value: LIST_PRICES.PRO.yearly,
          dueDate: FIRST_DUE_DATE,
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: `tier:${PRO}:trainer:${trainerId}`,
        },
      });

    const yearlyCheckout = { tier: FREE, billingCycle: YEARLY, priceAmount: LIST_PRICES.PRO.yearly, checkoutPendingSince: NOW };

    it.each(TRAINER_KINDS)('should activate the purchased tier for %s', async (_label, seed, key) => {
      const { trainerId } = seedPlanFor(seed, key, yearlyCheckout);

      await confirmCheckout(key, trainerId);

      expect(storedSubscription(trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, checkoutPendingSince: null });
    });

    it('should end the period of an admin trainer one year after the due date, as with billing on', async () => {
      const { trainerId } = seedPlanFor(seedAdminTrainer, 'admin', yearlyCheckout);

      await confirmCheckout('admin', trainerId);

      expect(utcDay(storedSubscription(trainerId).currentPeriodEnd)).toBe(ONE_YEAR_LATER);
    });

    it('should end the period of a non-admin trainer one month after the due date, as with billing off', async () => {
      const { trainerId } = seedPlanFor(seedPlainTrainer, 'plain', yearlyCheckout);

      await confirmCheckout('plain', trainerId);

      expect(utcDay(storedSubscription(trainerId).currentPeriodEnd)).toBe(ONE_MONTH_LATER);
    });
  });

  describe('PAYMENT_REFUNDED of the payment of the current period', () => {
    const paidPro = {
      tier: PRO,
      status: ACTIVE,
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      currentPeriodStart: CURRENT_DUE_DATE,
      currentPeriodEnd: new Date(CURRENT_DUE_DATE.getTime() + 30 * DAY_MS),
    };

    const refund = (key) =>
      deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED,
        payment: { id: `pay_admins_current_${key}`, subscription: asaasSubscriptionIdOf(key), dueDate: utcDay(CURRENT_DUE_DATE) },
      });

    const seedPaidPlanFor = (seed, key) => {
      const seeded = seedPlanFor(seed, key, paidPro);
      seedPayment(seeded.subscriptionId, `pay_admins_current_${key}`, ASAAS_PAYMENT_STATUSES.CONFIRMED);
      return seeded;
    };

    it.each(TRAINER_KINDS)('should mark the payment of %s as REFUNDED', async (_label, seed, key) => {
      seedPaidPlanFor(seed, key);

      await refund(key);

      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: `pay_admins_current_${key}` }).status).toBe(
        ASAAS_PAYMENT_STATUSES.REFUNDED,
      );
    });

    it('should revoke the plan of an admin trainer to FREE, as with billing on', async () => {
      const { trainerId } = seedPaidPlanFor(seedAdminTrainer, 'admin');

      await refund('admin');

      expect(storedSubscription(trainerId).tier).toBe(FREE);
    });

    it('should keep the plan of a non-admin trainer, as with billing off', async () => {
      const { trainerId } = seedPaidPlanFor(seedPlainTrainer, 'plain');

      await refund('plain');

      expect(storedSubscription(trainerId).tier).toBe(PRO);
    });
  });

  describe('PAYMENT_DELETED of an unpaid charge', () => {
    const deleteCharge = (key) =>
      deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_DELETED,
        payment: { id: `pay_admins_unpaid_${key}`, subscription: asaasSubscriptionIdOf(key) },
      });

    const seedUnpaidChargeFor = (seed, key) => {
      const seeded = seedPlanFor(seed, key, { tier: PRO, status: ACTIVE, billingCycle: MONTHLY });
      seedPayment(seeded.subscriptionId, `pay_admins_unpaid_${key}`, ASAAS_PAYMENT_STATUSES.PENDING);
      return seeded;
    };

    it('should handle the event for an admin trainer and forget the charge, as with billing on', async () => {
      seedUnpaidChargeFor(seedAdminTrainer, 'admin');

      await expect(deleteCharge('admin')).resolves.toBe(true);
      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: 'pay_admins_unpaid_admin' })).toBeNull();
    });

    it('should ignore the event for a non-admin trainer and keep the charge, as with billing off', async () => {
      seedUnpaidChargeFor(seedPlainTrainer, 'plain');

      await expect(deleteCharge('plain')).resolves.toBe(false);
      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: 'pay_admins_unpaid_plain' })).not.toBeNull();
    });
  });
});
