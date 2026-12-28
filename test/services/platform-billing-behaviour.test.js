import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  PAST_DUE_GRACE_DAYS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { createStripeFake } from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_behaviour_1';
const SCHEDULED_SUBSCRIPTION_ID = 'sub_behaviour_stripe_trial';
const DAYS_PAST_GRACE = PAST_DUE_GRACE_DAYS + 3;
const STUDENTS_OVER_FREE_CAP = PLAN_LIMITS.FREE.studentCap + 2;
const BETA_NOTICE_DAYS_LEFT = 14;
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

      it('should still downgrade the row and drop the legacy Asaas subscription on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
      });

      it('should still enforce the FREE cap on read', async () => {
        await getTrainerPlan(world.prisma, trainerId);

        expect(activeStudentIds(world, trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      });
    });
  });

  describe('billing job', () => {
    let emailHandler;

    const runJob = (now) =>
      runPlatformBillingJob(world.prisma, { now, stripe: createStripeFake(), emailHandler, logger });

    beforeEach(() => {
      emailHandler = createBillingEmailHandler();
    });

    describe('beta-ending emails', () => {
      const noticeDay = new Date(BETA_END.getTime() - BETA_NOTICE_DAYS_LEFT * DAY_MS);

      beforeEach(() => {
        enableBilling({ betaEndDate: BETA_END_DATE });
      });

      it('should skip a BETA trainer whose first charge waits in a Stripe trial', async () => {
        seedTrainer(world, {
          key: 'scheduled',
          subscription: {
            tier: BETA,
            stripeSubscriptionId: SCHEDULED_SUBSCRIPTION_ID,
            pendingTier: PRO,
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
          subscription: { tier: BETA, stripeSubscriptionId: SCHEDULED_SUBSCRIPTION_ID, pendingTier: PRO },
        });

        await runJob(noticeDay);

        const recipients = emailHandler.sendPlatformBetaEndingEmail.mock.calls.map(([args]) => args.to);
        expect(recipients).toEqual([unscheduled.email]);
      });

      it('should record no notification for the trainer it skipped', async () => {
        const scheduled = seedTrainer(world, {
          key: 'scheduled',
          subscription: { tier: BETA, stripeSubscriptionId: SCHEDULED_SUBSCRIPTION_ID, pendingTier: PRO },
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
