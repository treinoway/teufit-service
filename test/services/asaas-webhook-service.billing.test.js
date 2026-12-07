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
import {
  DAY_MS,
  LIST_PRICES,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_webhook_1';
const CURRENT_PAYMENT_ID = 'pay_current_period';
const PREVIOUS_PAYMENT_ID = 'pay_previous_period';
const FIRST_PAYMENT_ID = 'pay_first_charge';
const FIRST_DUE_DATE = '2027-03-10';
const ONE_YEAR_LATER = '2028-03-10';
const ONE_MONTH_LATER = '2027-04-10';
const RECENT_STUDENTS = ['student-1', 'student-2', 'student-3'];
const REVOKING_EVENTS = [
  ['a refund', 'PAYMENT_REFUNDED'],
  ['a chargeback', 'PAYMENT_CHARGEBACK_REQUESTED'],
];

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

describe('Asaas webhook with platform billing on', () => {
  let world;
  let trainerId;
  let subscriptionId;
  let logger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription: { asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, ...subscription } }));
    subscriptionId = world.row('platformSubscription', { trainerId }).id;
  };

  const seedFiveStudents = () => {
    RECENT_STUDENTS.forEach((studentId, index) =>
      seedStudent(world, trainerId, studentId, {
        lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS),
        createdAt: new Date(NOW.getTime() - 300 * DAY_MS),
      }),
    );
    seedStudent(world, trainerId, 'student-4', { lastWorkoutAt: new Date(NOW.getTime() - 90 * DAY_MS) });
    seedStudent(world, trainerId, 'student-5', { lastWorkoutAt: null });
  };

  const seedConfirmedPayment = (asaasPaymentId, dueDate) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId,
      asaasPaymentId,
      amount: LIST_PRICES.PRO.monthly,
      billingType: ASAAS_BILLING_TYPES.PIX,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      dueDate,
      paidAt: dueDate,
      createdAt: dueDate,
    });

  const paymentPayload = (overrides = {}) => ({
    id: FIRST_PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    value: LIST_PRICES.PRO.monthly,
    dueDate: FIRST_DUE_DATE,
    billingType: ASAAS_BILLING_TYPES.PIX,
    externalReference: `tier:${PRO}:trainer:${trainerId}`,
    ...overrides,
  });

  const deliver = (event) => handleWebhookEvent(world.prisma, event, logger);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    logger = createLogger();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('PAYMENT_CONFIRMED period', () => {
    it('should set currentPeriodEnd to the due date + 1 year for a YEARLY subscription', async () => {
      seedPlan({ tier: FREE, billingCycle: YEARLY, priceAmount: LIST_PRICES.PRO.yearly, checkoutPendingSince: NOW });

      await deliver({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: paymentPayload({ value: LIST_PRICES.PRO.yearly }) });

      expect(utcDay(storedSubscription().currentPeriodEnd)).toBe(ONE_YEAR_LATER);
    });

    it('should activate the purchased tier when the YEARLY payment is confirmed', async () => {
      seedPlan({ tier: FREE, billingCycle: YEARLY, priceAmount: LIST_PRICES.PRO.yearly, checkoutPendingSince: NOW });

      await deliver({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: paymentPayload({ value: LIST_PRICES.PRO.yearly }) });

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, checkoutPendingSince: null, billingCycle: YEARLY });
    });

    it('should keep the due date + 1 month for a MONTHLY subscription', async () => {
      seedPlan({ tier: FREE, billingCycle: MONTHLY, priceAmount: LIST_PRICES.PRO.monthly, checkoutPendingSince: NOW });

      await deliver({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: paymentPayload() });

      expect(utcDay(storedSubscription().currentPeriodEnd)).toBe(ONE_MONTH_LATER);
    });
  });

  describe('subscription inactivated', () => {
    const seedCancelled = (currentPeriodEnd) => {
      seedPlan({ tier: PRO, status: ACTIVE, cancelAtPeriodEnd: true, currentPeriodEnd, billingCycle: MONTHLY });
      seedFiveStudents();
    };

    const deliverInactivation = () =>
      deliver({ event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_INACTIVATED, subscription: { id: ASAAS_SUBSCRIPTION_ID } });

    it('should recognise the inactivation event', async () => {
      seedCancelled(new Date(NOW.getTime() - DAY_MS));

      await expect(deliverInactivation()).resolves.toBe(true);
    });

    it('should move the subscription to FREE when the paid period is over', async () => {
      seedCancelled(new Date(NOW.getTime() - DAY_MS));

      await deliverInactivation();

      expect(storedSubscription().tier).toBe(FREE);
    });

    it('should enforce the FREE cap on the most recently active students', async () => {
      seedCancelled(new Date(NOW.getTime() - DAY_MS));

      await deliverInactivation();

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should keep the plan while the paid period is still running', async () => {
      seedCancelled(new Date(NOW.getTime() + 10 * DAY_MS));

      await deliverInactivation();

      expect(storedSubscription().tier).toBe(PRO);
      expect(activeStudentIds(world, trainerId)).toHaveLength(5);
    });
  });

  describe.each(REVOKING_EVENTS)('%s of the current period', (_label, eventKey) => {
    const currentDueDate = new Date(NOW.getTime() - 5 * DAY_MS);
    const previousDueDate = new Date(NOW.getTime() - 35 * DAY_MS);

    beforeEach(() => {
      seedPlan({
        tier: PRO,
        status: ACTIVE,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: currentDueDate,
        currentPeriodEnd: new Date(currentDueDate.getTime() + 30 * DAY_MS),
      });
      seedFiveStudents();
      seedConfirmedPayment(PREVIOUS_PAYMENT_ID, previousDueDate);
      seedConfirmedPayment(CURRENT_PAYMENT_ID, currentDueDate);
    });

    const deliverFor = (asaasPaymentId, dueDate) =>
      deliver({
        event: ASAAS_WEBHOOK_EVENTS[eventKey],
        payment: paymentPayload({ id: asaasPaymentId, dueDate: utcDay(dueDate) }),
      });

    it('should recognise the event', async () => {
      await expect(deliverFor(CURRENT_PAYMENT_ID, currentDueDate)).resolves.toBe(true);
    });

    it('should revoke the tier to FREE', async () => {
      await deliverFor(CURRENT_PAYMENT_ID, currentDueDate);

      expect(storedSubscription().tier).toBe(FREE);
    });

    it('should enforce the FREE cap on the most recently active students', async () => {
      await deliverFor(CURRENT_PAYMENT_ID, currentDueDate);

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should keep the tier when the payment belongs to a previous period', async () => {
      await deliverFor(PREVIOUS_PAYMENT_ID, previousDueDate);

      expect(storedSubscription().tier).toBe(PRO);
      expect(activeStudentIds(world, trainerId)).toHaveLength(5);
    });
  });

  describe('PAYMENT_REFUNDED bookkeeping', () => {
    it('should mark the refunded payment as REFUNDED', async () => {
      const dueDate = new Date(NOW.getTime() - 5 * DAY_MS);
      seedPlan({ tier: PRO, status: ACTIVE, billingCycle: MONTHLY, currentPeriodEnd: new Date(dueDate.getTime() + 30 * DAY_MS) });
      seedConfirmedPayment(CURRENT_PAYMENT_ID, dueDate);

      await deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED,
        payment: paymentPayload({ id: CURRENT_PAYMENT_ID, dueDate: utcDay(dueDate) }),
      });

      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: CURRENT_PAYMENT_ID }).status).toBe(
        ASAAS_PAYMENT_STATUSES.REFUNDED,
      );
    });
  });
});

describe('Asaas webhook with platform billing off', () => {
  let world;
  let trainerId;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    setBillingConfig({ enabled: false });
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier: PRO,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        currentPeriodEnd: new Date(NOW.getTime() + 25 * DAY_MS),
      },
    }));
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should keep the tier on a refund, as today', async () => {
    const subscriptionId = world.row('platformSubscription', { trainerId }).id;
    world.insert('platformSubscriptionPayment', {
      subscriptionId,
      asaasPaymentId: CURRENT_PAYMENT_ID,
      amount: LIST_PRICES.PRO.monthly,
      billingType: ASAAS_BILLING_TYPES.PIX,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      dueDate: new Date(NOW.getTime() - 5 * DAY_MS),
    });

    await handleWebhookEvent(
      world.prisma,
      {
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED,
        payment: { id: CURRENT_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID, dueDate: utcDay(new Date(NOW.getTime() - 5 * DAY_MS)) },
      },
      createLogger(),
    );

    expect(world.row('platformSubscription', { trainerId }).tier).toBe(PRO);
  });
});
