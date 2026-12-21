import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PAST_DUE_GRACE_DAYS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_GRACE_DAYS,
  FOUNDER_PRICES,
  LIST_PRICES,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PIX } = ASAAS_BILLING_TYPES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_behaviour_1';
const SCHEDULED_SUBSCRIPTION_ID = 'sub_behaviour_scheduled';
const OVERDUE_PAYMENT_ID = 'pay_overdue_1';
const CURRENT_PAYMENT_ID = 'pay_current_1';
const DAYS_PAST_GRACE = PAST_DUE_GRACE_DAYS + 3;
const STUDENTS_OVER_FREE_CAP = PLAN_LIMITS.FREE.studentCap + 2;
const BETA_NOTICE_DAYS_LEFT = 14;
const REVOKING_EVENTS = [
  ['a refund', ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED],
  ['a chargeback', ASAAS_WEBHOOK_EVENTS.PAYMENT_CHARGEBACK_REQUESTED],
];
const RELEASED_ASAAS_LINK = {
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  founderPricing: false,
};

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return date.toISOString().slice(0, 10);
}

describe('platform billing behaviour beyond the locked tests', () => {
  let world;
  let trainerId;
  let logger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedStudents = (count) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS) });
    }
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    logger = createLogger();
    enableBilling();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('getTrainerPlan on a plan past due beyond the grace period', () => {
    const seedLongPastDue = () => {
      seedPlan({
        tier: PRO,
        status: PAST_DUE,
        pastDueSince: new Date(NOW.getTime() - DAYS_PAST_GRACE * DAY_MS),
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
      });
      seedStudents(STUDENTS_OVER_FREE_CAP);
    };

    describe('with platform billing on', () => {
      beforeEach(seedLongPastDue);

      it('should answer the paid tier, still past due, with its limits', async () => {
        const plan = await getTrainerPlan(world.prisma, trainerId);

        expect(plan).toMatchObject({ tier: PRO, status: PAST_DUE, limits: PLAN_LIMITS.PRO });
      });

      it('should not downgrade the row on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      });

      it('should not block any student on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
      });
    });

    describe('with platform billing off', () => {
      beforeEach(() => {
        setBillingConfig({ enabled: false });
        seedLongPastDue();
      });

      it('should still answer FREE on read', async () => {
        const plan = await getTrainerPlan(world.prisma, trainerId);

        expect(plan).toMatchObject({ tier: FREE, status: ACTIVE, limits: PLAN_LIMITS.FREE });
      });

      it('should still downgrade the row and drop the Asaas subscription on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
      });

      it('should still enforce the FREE cap on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      });
    });
  });

  describe('webhook PAYMENT_OVERDUE', () => {
    const deliverOverdue = (asaasSubscriptionId) =>
      handleWebhookEvent(
        world.prisma,
        {
          event: ASAAS_WEBHOOK_EVENTS.PAYMENT_OVERDUE,
          payment: {
            id: OVERDUE_PAYMENT_ID,
            subscription: asaasSubscriptionId,
            value: LIST_PRICES.PRO.monthly,
            dueDate: utcDay(new Date(NOW.getTime() - DAY_MS)),
            billingType: PIX,
          },
        },
        logger,
      );

    describe('on a checkout that was never paid', () => {
      const pendingSince = new Date(NOW.getTime() - 2 * DAY_MS);

      beforeEach(() => {
        seedPlan({
          tier: FREE,
          status: ACTIVE,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: pendingSince,
          billingCycle: MONTHLY,
          priceAmount: LIST_PRICES.PRO.monthly,
        });
      });

      it('should leave the subscription row unchanged', async () => {
        const before = storedSubscription();

        await deliverOverdue(ASAAS_SUBSCRIPTION_ID);

        expect(storedSubscription()).toEqual(before);
      });

      it('should still record the charge as OVERDUE', async () => {
        await deliverOverdue(ASAAS_SUBSCRIPTION_ID);

        expect(world.row('platformSubscriptionPayment', { asaasPaymentId: OVERDUE_PAYMENT_ID })).toMatchObject({
          status: ASAAS_PAYMENT_STATUSES.OVERDUE,
          subscriptionId: storedSubscription().id,
        });
      });

      it('should recognise the event', async () => {
        await expect(deliverOverdue(ASAAS_SUBSCRIPTION_ID)).resolves.toBe(true);
      });
    });

    describe('on the scheduled first charge of a BETA trainer', () => {
      beforeEach(() => {
        seedPlan({
          tier: BETA,
          status: ACTIVE,
          asaasSubscriptionId: SCHEDULED_SUBSCRIPTION_ID,
          checkoutPendingSince: new Date(NOW.getTime() - 40 * DAY_MS),
          billingCycle: MONTHLY,
          priceAmount: FOUNDER_PRICES.PRO.monthly,
          founderPricing: true,
        });
      });

      it('should mark the subscription PAST_DUE from now', async () => {
        await deliverOverdue(SCHEDULED_SUBSCRIPTION_ID);

        expect(storedSubscription()).toMatchObject({ status: PAST_DUE, pastDueSince: NOW });
      });

      it('should keep the BETA tier and the scheduled subscription', async () => {
        await deliverOverdue(SCHEDULED_SUBSCRIPTION_ID);

        expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: SCHEDULED_SUBSCRIPTION_ID });
      });
    });

    describe('on a renewal of a paid plan', () => {
      it('should mark the subscription PAST_DUE from now', async () => {
        seedPlan({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, billingCycle: MONTHLY });

        await deliverOverdue(ASAAS_SUBSCRIPTION_ID);

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE, pastDueSince: NOW });
      });

      it('should keep the date the plan first went past due', async () => {
        const pastDueSince = new Date(NOW.getTime() - 3 * DAY_MS);
        seedPlan({ tier: PRO, status: PAST_DUE, pastDueSince, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });

        await deliverOverdue(ASAAS_SUBSCRIPTION_ID);

        expect(storedSubscription().pastDueSince).toEqual(pastDueSince);
      });
    });
  });

  describe.each(REVOKING_EVENTS)('webhook: %s of the current period', (_label, eventType) => {
    const currentDueDate = new Date(NOW.getTime() - 5 * DAY_MS);
    const asaas = { config: ASAAS_CONFIG, httpClient: vi.fn() };

    const seedPaidPlan = (overrides = {}) => {
      seedPlan({
        tier: PRO,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: currentDueDate,
        currentPeriodEnd: new Date(currentDueDate.getTime() + 30 * DAY_MS),
        ...overrides,
      });
      world.insert('platformSubscriptionPayment', {
        subscriptionId: storedSubscription().id,
        asaasPaymentId: CURRENT_PAYMENT_ID,
        amount: LIST_PRICES.PRO.monthly,
        billingType: PIX,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        dueDate: currentDueDate,
        paidAt: currentDueDate,
      });
    };

    const deliver = (asaasAccess) =>
      handleWebhookEvent(
        world.prisma,
        {
          event: eventType,
          payment: { id: CURRENT_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID, dueDate: utcDay(currentDueDate), billingType: PIX },
        },
        logger,
        asaasAccess,
      );

    it('should release the Asaas link and the billing terms of the row', async () => {
      seedPaidPlan();

      await deliver();

      expect(storedSubscription()).toMatchObject({ ...RELEASED_ASAAS_LINK, tier: FREE, status: ACTIVE });
    });

    it('should start the founder countdown for a founder subscription', async () => {
      seedPaidPlan({ priceAmount: FOUNDER_PRICES.PRO.monthly, founderPricing: true });

      await deliver();

      expect(storedSubscription().founderEligibleUntil).toEqual(new Date(NOW.getTime() + FOUNDER_GRACE_DAYS * DAY_MS));
    });

    it('should give no founder countdown to a subscription that never had the founder price', async () => {
      seedPaidPlan();

      await deliver();

      expect(storedSubscription().founderEligibleUntil).toBeNull();
    });

    it('should clear a pending tier change and a scheduled cancellation', async () => {
      seedPaidPlan({ pendingTier: DIAMOND, cancelAtPeriodEnd: true });

      await deliver();

      expect(storedSubscription()).toMatchObject({ pendingTier: null, cancelAtPeriodEnd: false });
    });

    it('should delete the subscription at Asaas when the caller gives Asaas access', async () => {
      seedPaidPlan();

      await deliver(asaas);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(asaas.httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    });

    it('should not call Asaas when the caller gives no Asaas access', async () => {
      seedPaidPlan();

      await deliver();

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should still revoke the tier when Asaas fails to delete the subscription', async () => {
      seedPaidPlan();
      asaasClient.deleteSubscription.mockRejectedValue(new TypeError('fetch failed'));

      await expect(deliver(asaas)).resolves.toBe(true);
      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
    });
  });

  describe('webhook: chargeback and inactivation with platform billing off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
      seedPlan({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it.each([
      ['PAYMENT_CHARGEBACK_REQUESTED', { payment: { id: CURRENT_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID } }],
      ['SUBSCRIPTION_INACTIVATED', { subscription: { id: ASAAS_SUBSCRIPTION_ID } }],
    ])('should treat %s as unrecognized and keep the plan', async (eventKey, payload) => {
      const recognised = await handleWebhookEvent(world.prisma, { event: ASAAS_WEBHOOK_EVENTS[eventKey], ...payload }, logger);

      expect(recognised).toBe(false);
      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });
  });

  describe('webhook SUBSCRIPTION_INACTIVATED', () => {
    const asaas = { config: ASAAS_CONFIG, httpClient: vi.fn() };

    const seedActivePlan = (currentPeriodEnd, overrides = {}) => {
      seedPlan({
        tier: PRO,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        cancelAtPeriodEnd: false,
        currentPeriodEnd,
        ...overrides,
      });
      seedStudents(STUDENTS_OVER_FREE_CAP);
    };

    const deliverInactivation = (asaasAccess) =>
      handleWebhookEvent(
        world.prisma,
        { event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_INACTIVATED, subscription: { id: ASAAS_SUBSCRIPTION_ID } },
        logger,
        asaasAccess,
      );

    describe('before currentPeriodEnd', () => {
      beforeEach(() => {
        seedActivePlan(new Date(NOW.getTime() + 10 * DAY_MS));
      });

      it('should set cancelAtPeriodEnd on a plan that was not cancelled', async () => {
        await deliverInactivation();

        expect(storedSubscription().cancelAtPeriodEnd).toBe(true);
      });

      it('should keep the tier, the Asaas link and every student', async () => {
        await deliverInactivation(asaas);

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_OVER_FREE_CAP);
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });

      it('should be moved to FREE by the billing job once the period is over', async () => {
        await deliverInactivation();
        const afterPeriodEnd = new Date(NOW.getTime() + 11 * DAY_MS);

        await runPlatformBillingJob(world.prisma, {
          now: afterPeriodEnd,
          asaasConfig: ASAAS_CONFIG,
          httpClient: vi.fn(),
          emailHandler: createBillingEmailHandler(),
          logger,
        });

        expect(storedSubscription()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false });
      });
    });

    describe('after currentPeriodEnd', () => {
      it('should release the Asaas link when the plan falls to FREE', async () => {
        seedActivePlan(new Date(NOW.getTime() - DAY_MS));

        await deliverInactivation();

        expect(storedSubscription()).toMatchObject({ ...RELEASED_ASAAS_LINK, tier: FREE });
      });

      it('should start the founder countdown for a founder subscription', async () => {
        seedActivePlan(new Date(NOW.getTime() - DAY_MS), { priceAmount: FOUNDER_PRICES.PRO.monthly, founderPricing: true });

        await deliverInactivation();

        expect(storedSubscription().founderEligibleUntil).toEqual(new Date(NOW.getTime() + FOUNDER_GRACE_DAYS * DAY_MS));
      });
    });

    describe('for a row that is not on a paid tier', () => {
      it('should leave a BETA trainer with a scheduled charge untouched', async () => {
        seedPlan({ tier: BETA, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, checkoutPendingSince: new Date(NOW.getTime() - DAY_MS) });
        const before = storedSubscription();

        await deliverInactivation();

        expect(storedSubscription()).toEqual(before);
      });
    });
  });

  describe('billing job', () => {
    let emailHandler;

    const runJob = (now) =>
      runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient: vi.fn(), emailHandler, logger });

    beforeEach(() => {
      emailHandler = createBillingEmailHandler();
    });

    describe('beta-ending emails', () => {
      const noticeDay = new Date(BETA_END.getTime() - BETA_NOTICE_DAYS_LEFT * DAY_MS);

      beforeEach(() => {
        enableBilling({ betaEndDate: BETA_END_DATE });
      });

      it('should skip a BETA trainer who already scheduled the first charge', async () => {
        seedTrainer(world, {
          key: 'scheduled',
          subscription: {
            tier: BETA,
            asaasSubscriptionId: SCHEDULED_SUBSCRIPTION_ID,
            checkoutPendingSince: new Date(noticeDay.getTime() - DAY_MS),
            founderPricing: true,
          },
        });

        await runJob(noticeDay);

        expect(emailHandler.sendPlatformBetaEndingEmail).not.toHaveBeenCalled();
      });

      it('should email only the BETA trainers without a scheduled charge', async () => {
        const unscheduled = seedTrainer(world, { key: 'unscheduled', subscription: { tier: BETA } });
        seedTrainer(world, {
          key: 'scheduled',
          subscription: { tier: BETA, asaasSubscriptionId: SCHEDULED_SUBSCRIPTION_ID, checkoutPendingSince: noticeDay },
        });

        await runJob(noticeDay);

        const recipients = emailHandler.sendPlatformBetaEndingEmail.mock.calls.map(([args]) => args.to);
        expect(recipients).toEqual([unscheduled.email]);
      });

      it('should record no notification for the trainer it skipped', async () => {
        const scheduled = seedTrainer(world, {
          key: 'scheduled',
          subscription: { tier: BETA, asaasSubscriptionId: SCHEDULED_SUBSCRIPTION_ID, checkoutPendingSince: noticeDay },
        });

        await runJob(noticeDay);

        expect(world.rows('platformBillingNotification', { trainerId: scheduled.trainerId })).toEqual([]);
      });
    });

    describe('with PLATFORM_BILLING_ENABLED off', () => {
      beforeEach(() => {
        setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      });

      it('should answer null', async () => {
        await expect(runJob(NOW)).resolves.toBeNull();
      });

      it('should not end an expired trial', async () => {
        seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() - DAY_MS) });

        await runJob(NOW);

        expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: TRIALING });
      });

      it('should not downgrade a plan past due beyond the grace period', async () => {
        seedPlan({
          tier: PRO,
          status: PAST_DUE,
          pastDueSince: new Date(NOW.getTime() - DAYS_PAST_GRACE * DAY_MS),
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        });

        await runJob(NOW);

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      });

      it('should not end a cancelled period', async () => {
        seedPlan({
          tier: PRO,
          status: ACTIVE,
          cancelAtPeriodEnd: true,
          currentPeriodEnd: new Date(NOW.getTime() - DAY_MS),
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        });

        await runJob(NOW);

        expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
      });

      it('should send no email of any kind and record no notification', async () => {
        seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + DAY_MS) });
        seedTrainer(world, { key: 'b', subscription: { tier: PRO, status: PAST_DUE, pastDueSince: new Date(NOW.getTime() - DAY_MS) } });

        await runJob(NOW);

        for (const send of Object.values(emailHandler)) expect(send).not.toHaveBeenCalled();
        expect(world.rows('platformBillingNotification')).toEqual([]);
      });
    });
  });
});
