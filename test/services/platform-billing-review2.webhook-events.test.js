import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { listPlatformPayments } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PENDING, OVERDUE, CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review2_events_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review2_events_1';
const DELETED_PAYMENT_ID = 'pay_review2_deleted';
const KEPT_PAYMENT_ID = 'pay_review2_kept';
const UNKNOWN_PAYMENT_ID = 'pay_review2_unknown';
const PAYMENT_DELETED_EVENT = 'PAYMENT_DELETED';
const STUDENTS_OVER_FREE_CAP = PLAN_LIMITS.FREE.studentCap + 2;

const PENDING_CHECKOUT = Object.freeze({
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
  billingCycle: MONTHLY,
  priceAmount: LIST_PRICES.PRO.monthly,
  cpfCnpj: VALID_CPF,
});

const PAID_PRO = Object.freeze({
  tier: PRO,
  status: ACTIVE,
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  billingCycle: MONTHLY,
  priceAmount: LIST_PRICES.PRO.monthly,
});

const ROWS_NOT_BILLED_YET = [
  ['a DIAMOND trial with an unpaid checkout', { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS), ...PENDING_CHECKOUT }],
  ['a PRO tier granted by an admin with an unpaid checkout', { tier: PRO, status: ACTIVE, ...PENDING_CHECKOUT }],
  [
    'a DIAMOND trial linked to an Asaas subscription without the open-checkout mark',
    { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS), ...PENDING_CHECKOUT, checkoutPendingSince: null },
  ],
];

describe('Asaas webhook events with platform billing on (review round 2)', () => {
  let world;
  let trainerId;
  let logger;
  let asaas;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedStudents = (count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS) });
    }
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const deliver = (event) => handleWebhookEvent(world.prisma, event, logger, asaas);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    logger = createLogger();
    asaas = { config: ASAAS_CONFIG, httpClient: vi.fn() };
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('SUBSCRIPTION_INACTIVATED', () => {
    const deliverInactivation = () =>
      deliver({ event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_INACTIVATED, subscription: { id: ASAAS_SUBSCRIPTION_ID } });

    describe.each(ROWS_NOT_BILLED_YET)('for %s', (_label, subscription) => {
      beforeEach(() => {
        seedPlan(subscription);
        seedStudents(STUDENTS_OVER_FREE_CAP);
      });

      it('should keep the tier and the status', async () => {
        await deliverInactivation();

        expect(storedSubscription()).toMatchObject({ tier: subscription.tier, status: subscription.status });
      });

      it('should keep every student active', async () => {
        await deliverInactivation();

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
      });

      it('should not schedule the end of the plan', async () => {
        await deliverInactivation();

        expect(storedSubscription()).toMatchObject({ tier: subscription.tier, cancelAtPeriodEnd: false });
      });

      it('should still acknowledge the event', async () => {
        await expect(deliverInactivation()).resolves.toBe(true);
      });
    });

    describe('for a paid plan', () => {
      it('should move it to FREE with the cap applied when the paid period is over', async () => {
        seedPlan({ ...PAID_PRO, currentPeriodEnd: new Date(NOW.getTime() - DAY_MS) });
        seedStudents(STUDENTS_OVER_FREE_CAP);

        await deliverInactivation();

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      });

      it('should keep it until the end of the period when the paid period still runs', async () => {
        seedPlan({ ...PAID_PRO, currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY_MS) });
        seedStudents(STUDENTS_OVER_FREE_CAP);

        await deliverInactivation();

        expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
      });
    });
  });

  describe('PAYMENT_DELETED', () => {
    const seedPayment = (asaasPaymentId, status, dueDate) =>
      world.insert('platformSubscriptionPayment', {
        subscriptionId: storedSubscription().id,
        asaasPaymentId,
        amount: LIST_PRICES.PRO.monthly,
        billingType: ASAAS_BILLING_TYPES.PIX,
        status,
        dueDate: new Date(dueDate),
        paidAt: status === CONFIRMED ? new Date(dueDate) : null,
        invoiceUrl: `https://sandbox.asaas.com/i/${asaasPaymentId}`,
      });

    const deliverDeletion = (asaasPaymentId) =>
      deliver({ event: PAYMENT_DELETED_EVENT, payment: { id: asaasPaymentId, subscription: ASAAS_SUBSCRIPTION_ID } });

    const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

    const listedStatuses = async () => (await listPlatformPayments(world.prisma, trainerId)).payments.map((payment) => payment.status);

    beforeEach(() => {
      seedPlan({ ...PAID_PRO, currentPeriodEnd: new Date(NOW.getTime() + 10 * DAY_MS) });
      seedPayment(KEPT_PAYMENT_ID, CONFIRMED, '2027-03-01');
    });

    it('should be named in the webhook event constants', () => {
      expect(ASAAS_WEBHOOK_EVENTS.PAYMENT_DELETED).toBe(PAYMENT_DELETED_EVENT);
    });

    it('should be recognised', async () => {
      seedPayment(DELETED_PAYMENT_ID, PENDING, '2027-04-01');

      await expect(deliverDeletion(DELETED_PAYMENT_ID)).resolves.toBe(true);
    });

    describe.each([PENDING, OVERDUE])('of a %s charge', (status) => {
      beforeEach(() => {
        seedPayment(DELETED_PAYMENT_ID, status, '2027-04-01');
      });

      it('should take the charge out of the payments list', async () => {
        await deliverDeletion(DELETED_PAYMENT_ID);

        expect(await listedStatuses()).toEqual([CONFIRMED]);
      });

      it('should delete the stored payment row', async () => {
        await deliverDeletion(DELETED_PAYMENT_ID);

        expect(storedPayment(DELETED_PAYMENT_ID)).toBeNull();
      });

      it('should keep the other payments of the subscription', async () => {
        await deliverDeletion(DELETED_PAYMENT_ID);

        expect(storedPayment(DELETED_PAYMENT_ID)).toBeNull();
        expect(storedPayment(KEPT_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
      });

      it('should leave the subscription as it was', async () => {
        await deliverDeletion(DELETED_PAYMENT_ID);

        expect(storedPayment(DELETED_PAYMENT_ID)).toBeNull();
        expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      });

      it('should accept the same event twice', async () => {
        await deliverDeletion(DELETED_PAYMENT_ID);

        await expect(deliverDeletion(DELETED_PAYMENT_ID)).resolves.toBe(true);
        expect(await listedStatuses()).toEqual([CONFIRMED]);
      });
    });

    it.each([CONFIRMED, REFUNDED])('should keep a %s charge in the payments list', async (status) => {
      seedPayment(DELETED_PAYMENT_ID, status, '2027-04-01');

      await expect(deliverDeletion(DELETED_PAYMENT_ID)).resolves.toBe(true);

      expect(storedPayment(DELETED_PAYMENT_ID)).toMatchObject({ status });
      expect(await listedStatuses()).toEqual([status, CONFIRMED]);
    });

    it('should change nothing for a payment id it does not know', async () => {
      seedPayment(DELETED_PAYMENT_ID, PENDING, '2027-04-01');

      await expect(deliverDeletion(UNKNOWN_PAYMENT_ID)).resolves.toBe(true);

      expect(await listedStatuses()).toEqual([PENDING, CONFIRMED]);
    });
  });
});
