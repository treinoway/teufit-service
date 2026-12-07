import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import {
  ASAAS_CYCLES,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_GRACE_DAYS,
  FOUNDER_PRICES,
  HOUR_MS,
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

const BILLING_SERVICE_MODULE = '../../src/services/platform-billing-service.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const AFTER_BETA_END = new Date(BETA_END.getTime() + DAY_MS);
const ABANDONED_CHECKOUT_HOURS = 24;
const ASAAS_SUBSCRIPTION_ID = 'sub_asaas_job_1';
const TRIAL_NOTICE_DAYS = [7, 3, 1];
const BETA_NOTICE_DAYS = [45, 30, 14, 7, 3, 1];
const RECENT_STUDENTS = ['student-1', 'student-2', 'student-3'];

// Builds a date `days` before the reference instant (fractions allowed).
function daysBefore(reference, days) {
  return new Date(reference.getTime() - days * DAY_MS);
}

// Builds a date `days` after the reference instant (fractions allowed).
function daysAfter(reference, days) {
  return new Date(reference.getTime() + days * DAY_MS);
}

describe('runPlatformBillingJob', () => {
  let world;
  let emailHandler;
  let httpClient;
  let logger;

  const runJob = async (now = NOW) => {
    const { runPlatformBillingJob } = await import(BILLING_SERVICE_MODULE);
    return runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });
  };

  const subscriptionOf = (trainerId) => world.row('platformSubscription', { trainerId });

  const seedFiveStudents = (trainerId, reference = NOW) => {
    RECENT_STUDENTS.forEach((studentId, index) =>
      seedStudent(world, trainerId, studentId, {
        lastWorkoutAt: daysBefore(reference, index + 1),
        createdAt: daysBefore(reference, 300),
      }),
    );
    seedStudent(world, trainerId, 'student-4', { lastWorkoutAt: daysBefore(reference, 80), createdAt: daysBefore(reference, 30) });
    seedStudent(world, trainerId, 'student-5', { lastWorkoutAt: null, createdAt: daysBefore(reference, 5) });
  };

  beforeEach(() => {
    world = createBillingWorld();
    emailHandler = createBillingEmailHandler();
    httpClient = vi.fn();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('trial end', () => {
    it('should move a TRIALING subscription past trialEndsAt to FREE and ACTIVE', async () => {
      const { trainerId } = seedTrainer(world, {
        subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysBefore(NOW, 0.5) },
      });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE });
    });

    it('should keep only the 3 most recently active students when the trial ends', async () => {
      const { trainerId } = seedTrainer(world, {
        subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysBefore(NOW, 0.5) },
      });
      seedFiveStudents(trainerId);

      await runJob();

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should leave a TRIALING subscription alone before trialEndsAt', async () => {
      const { trainerId } = seedTrainer(world, {
        subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysAfter(NOW, 2) },
      });
      seedFiveStudents(trainerId);

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: DIAMOND, status: TRIALING });
      expect(activeStudentIds(world, trainerId)).toHaveLength(5);
    });

    it('should not downgrade a trainer who paid during the trial', async () => {
      const { trainerId } = seedTrainer(world, {
        subscription: {
          tier: PRO,
          status: ACTIVE,
          trialEndsAt: daysBefore(NOW, 3),
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          currentPeriodEnd: daysAfter(NOW, 20),
        },
      });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: PRO, status: ACTIVE });
    });
  });

  describe('beta end', () => {
    it('should move a BETA subscription to FREE and ACTIVE after BETA_END_DATE', async () => {
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE });
    });

    it('should keep the founder eligibility until BETA_END_DATE + 30 days', async () => {
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId).founderEligibleUntil?.getTime()).toBe(FOUNDER_EXPIRY_AFTER_BETA.getTime());
    });

    it('should enforce the FREE cap on the most recently active students when the beta ends', async () => {
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });
      seedFiveStudents(trainerId, AFTER_BETA_END);

      await runJob(AFTER_BETA_END);

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should leave a BETA subscription alone before BETA_END_DATE', async () => {
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });

      await runJob(daysBefore(BETA_END, 0.5));

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: BETA, status: ACTIVE, founderEligibleUntil: null });
    });

    it('should leave a BETA subscription alone when BETA_END_DATE is not configured', async () => {
      enableBilling({ betaEndDate: null });
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should keep BETA after BETA_END_DATE for a trainer whose first charge is scheduled', async () => {
      const { trainerId } = seedTrainer(world, {
        subscription: {
          tier: BETA,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: daysBefore(BETA_END, 10),
          billingCycle: ASAAS_CYCLES.MONTHLY,
          priceAmount: FOUNDER_PRICES.PRO.monthly,
          founderPricing: true,
        },
      });
      seedFiveStudents(trainerId, AFTER_BETA_END);

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: BETA, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      expect(activeStudentIds(world, trainerId)).toHaveLength(5);
    });

    it('should not treat the deferred checkout of a BETA trainer as abandoned', async () => {
      seedTrainer(world, {
        subscription: {
          tier: BETA,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: daysBefore(NOW, 10),
          founderPricing: true,
        },
      });

      await runJob();
      await runJob(AFTER_BETA_END);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });

  describe('past due', () => {
    const seedPastDue = (days, overrides = {}) =>
      seedTrainer(world, {
        subscription: {
          tier: PLATINUM,
          status: PAST_DUE,
          pastDueSince: daysBefore(NOW, days),
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          billingCycle: ASAAS_CYCLES.MONTHLY,
          priceAmount: LIST_PRICES.PLATINUM.monthly,
          ...overrides,
        },
      });

    it('should downgrade to FREE after 7 days past due without anyone reading the plan', async () => {
      const { trainerId } = seedPastDue(PAST_DUE_GRACE_DAYS + 0.1);

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE });
    });

    it('should enforce the FREE cap on the most recently active students on a past-due downgrade', async () => {
      const { trainerId } = seedPastDue(PAST_DUE_GRACE_DAYS + 0.1);
      seedFiveStudents(trainerId);

      await runJob();

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should keep the plan while the grace period is running', async () => {
      const { trainerId } = seedPastDue(PAST_DUE_GRACE_DAYS - 1);

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: PLATINUM, status: PAST_DUE });
    });

    it('should start the 30-day founder countdown when a founder subscription is downgraded', async () => {
      const pastDueDays = PAST_DUE_GRACE_DAYS + 0.1;
      const { trainerId } = seedPastDue(pastDueDays, { founderPricing: true, priceAmount: FOUNDER_PRICES.PLATINUM.monthly });

      await runJob();

      const graceEnd = daysAfter(daysBefore(NOW, pastDueDays), PAST_DUE_GRACE_DAYS);
      const until = subscriptionOf(trainerId).founderEligibleUntil?.getTime();
      expect(until).toBeGreaterThanOrEqual(daysAfter(graceEnd, FOUNDER_GRACE_DAYS).getTime());
      expect(until).toBeLessThanOrEqual(daysAfter(NOW, FOUNDER_GRACE_DAYS).getTime());
    });

    it('should not give a founder countdown to a subscription that never had the founder price', async () => {
      const { trainerId } = seedPastDue(PAST_DUE_GRACE_DAYS + 0.1);

      await runJob();

      expect(subscriptionOf(trainerId).founderEligibleUntil).toBeNull();
    });
  });

  describe('cancel at period end', () => {
    const seedCancelled = (currentPeriodEnd, overrides = {}) =>
      seedTrainer(world, {
        subscription: {
          tier: PRO,
          status: ACTIVE,
          cancelAtPeriodEnd: true,
          currentPeriodEnd,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          billingCycle: ASAAS_CYCLES.MONTHLY,
          priceAmount: LIST_PRICES.PRO.monthly,
          ...overrides,
        },
      });

    it('should move the subscription to FREE once currentPeriodEnd has passed', async () => {
      const { trainerId } = seedCancelled(daysBefore(NOW, 0.1));

      await runJob();

      expect(subscriptionOf(trainerId).tier).toBe(FREE);
    });

    it('should enforce the FREE cap on the most recently active students when the period ends', async () => {
      const { trainerId } = seedCancelled(daysBefore(NOW, 0.1));
      seedFiveStudents(trainerId);

      await runJob();

      expect(activeStudentIds(world, trainerId)).toEqual(RECENT_STUDENTS);
    });

    it('should keep the plan until currentPeriodEnd', async () => {
      const { trainerId } = seedCancelled(daysAfter(NOW, 3));

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
    });

    it('should not downgrade a subscription that was not cancelled when its period ends', async () => {
      const { trainerId } = seedCancelled(daysBefore(NOW, 0.1), { cancelAtPeriodEnd: false });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: PRO, status: ACTIVE });
    });

    it('should start the 30-day founder countdown when a cancelled founder subscription ends', async () => {
      const currentPeriodEnd = daysBefore(NOW, 0.1);
      const { trainerId } = seedCancelled(currentPeriodEnd, { founderPricing: true, priceAmount: FOUNDER_PRICES.PRO.monthly });

      await runJob();

      const until = subscriptionOf(trainerId).founderEligibleUntil?.getTime();
      expect(until).toBeGreaterThanOrEqual(daysAfter(currentPeriodEnd, FOUNDER_GRACE_DAYS).getTime());
      expect(until).toBeLessThanOrEqual(daysAfter(NOW, FOUNDER_GRACE_DAYS).getTime());
    });
  });

  describe('abandoned checkout', () => {
    const seedPendingCheckout = (hoursAgo) =>
      seedTrainer(world, {
        subscription: {
          tier: FREE,
          asaasCustomerId: 'cus_job_1',
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: new Date(NOW.getTime() - hoursAgo * HOUR_MS),
          billingCycle: ASAAS_CYCLES.MONTHLY,
          priceAmount: LIST_PRICES.PRO.monthly,
        },
      });

    it('should delete at Asaas a checkout that has been pending for more than 24 hours', async () => {
      seedPendingCheckout(ABANDONED_CHECKOUT_HOURS + 1);

      await runJob();

      expect(asaasClient.deleteSubscription).toHaveBeenCalledOnce();
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    });

    it('should clear the abandoned checkout from the subscription row and keep the tier', async () => {
      const { trainerId } = seedPendingCheckout(ABANDONED_CHECKOUT_HOURS + 1);

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({
        tier: FREE,
        asaasSubscriptionId: null,
        checkoutPendingSince: null,
        asaasCustomerId: 'cus_job_1',
      });
    });

    it('should keep a checkout that is younger than 24 hours', async () => {
      const { trainerId } = seedPendingCheckout(ABANDONED_CHECKOUT_HOURS - 1);

      await runJob();

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(subscriptionOf(trainerId).asaasSubscriptionId).toBe(ASAAS_SUBSCRIPTION_ID);
    });

    it('should never delete a paid subscription', async () => {
      seedTrainer(world, {
        subscription: {
          tier: PRO,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: null,
          currentPeriodEnd: daysAfter(NOW, 10),
        },
      });

      await runJob();

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });

  describe('emails', () => {
    describe('trial ending', () => {
      it.each(TRIAL_NOTICE_DAYS)('should send one trial-ending email %i day(s) before trialEndsAt', async (daysLeft) => {
        const { email } = seedTrainer(world, {
          subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysAfter(NOW, daysLeft) },
        });

        await runJob();

        expect(emailHandler.sendPlatformTrialEndingEmail).toHaveBeenCalledOnce();
        expect(emailHandler.sendPlatformTrialEndingEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email, daysLeft }));
      });

      it('should send no trial-ending email 10 days before trialEndsAt', async () => {
        seedTrainer(world, { subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysAfter(NOW, 10) } });

        await runJob();

        expect(emailHandler.sendPlatformTrialEndingEmail).not.toHaveBeenCalled();
      });

      it('should not repeat the trial-ending email when the job runs again', async () => {
        seedTrainer(world, { subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt: daysAfter(NOW, 3) } });

        await runJob();
        await runJob();
        await runJob(new Date(NOW.getTime() + HOUR_MS));

        expect(emailHandler.sendPlatformTrialEndingEmail).toHaveBeenCalledOnce();
      });

      it('should send a separate email for each trial milestone', async () => {
        const trialEndsAt = daysAfter(NOW, 7);
        seedTrainer(world, { subscription: { tier: DIAMOND, status: TRIALING, trialEndsAt } });

        await runJob(daysBefore(trialEndsAt, 7));
        await runJob(daysBefore(trialEndsAt, 3));

        const sentDaysLeft = emailHandler.sendPlatformTrialEndingEmail.mock.calls.map(([args]) => args.daysLeft);
        expect(sentDaysLeft).toEqual([7, 3]);
      });

      it('should send no trial-ending email to a trainer who is not on a trial', async () => {
        seedTrainer(world, { subscription: { tier: PRO, status: ACTIVE, trialEndsAt: daysAfter(NOW, 3) } });

        await runJob();

        expect(emailHandler.sendPlatformTrialEndingEmail).not.toHaveBeenCalled();
      });
    });

    describe('beta ending', () => {
      it.each(BETA_NOTICE_DAYS)('should send one beta-ending email %i day(s) before BETA_END_DATE', async (daysLeft) => {
        const { email } = seedTrainer(world, { subscription: { tier: BETA } });

        await runJob(daysBefore(BETA_END, daysLeft));

        expect(emailHandler.sendPlatformBetaEndingEmail).toHaveBeenCalledOnce();
        expect(emailHandler.sendPlatformBetaEndingEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email, daysLeft }));
      });

      it('should send no beta-ending email 60 days before BETA_END_DATE', async () => {
        seedTrainer(world, { subscription: { tier: BETA } });

        await runJob(daysBefore(BETA_END, 60));

        expect(emailHandler.sendPlatformBetaEndingEmail).not.toHaveBeenCalled();
      });

      it('should not repeat the beta-ending email when the job runs again', async () => {
        seedTrainer(world, { subscription: { tier: BETA } });
        const firstRun = daysBefore(BETA_END, 30);

        await runJob(firstRun);
        await runJob(firstRun);
        await runJob(new Date(firstRun.getTime() + HOUR_MS));

        expect(emailHandler.sendPlatformBetaEndingEmail).toHaveBeenCalledOnce();
      });

      it('should send one beta-ending email to each BETA trainer', async () => {
        const first = seedTrainer(world, { key: 'a', subscription: { tier: BETA } });
        const second = seedTrainer(world, { key: 'b', subscription: { tier: BETA } });
        seedTrainer(world, { key: 'c', subscription: { tier: PRO } });

        await runJob(daysBefore(BETA_END, 14));

        const recipients = emailHandler.sendPlatformBetaEndingEmail.mock.calls.map(([args]) => args.to).sort();
        expect(recipients).toEqual([first.email, second.email]);
      });

      it('should send no beta-ending email when BETA_END_DATE is not configured', async () => {
        enableBilling({ betaEndDate: null });
        seedTrainer(world, { subscription: { tier: BETA } });

        await runJob(daysBefore(BETA_END, 14));

        expect(emailHandler.sendPlatformBetaEndingEmail).not.toHaveBeenCalled();
      });
    });

    describe('payment failed', () => {
      const seedRecentlyPastDue = () =>
        seedTrainer(world, {
          subscription: {
            tier: PRO,
            status: PAST_DUE,
            pastDueSince: daysBefore(NOW, 1),
            asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          },
        });

      it('should send one payment-failed email to a trainer who is past due', async () => {
        const { email } = seedRecentlyPastDue();

        await runJob();

        expect(emailHandler.sendPlatformPaymentFailedEmail).toHaveBeenCalledOnce();
        expect(emailHandler.sendPlatformPaymentFailedEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
      });

      it('should not repeat the payment-failed email when the job runs again', async () => {
        seedRecentlyPastDue();

        await runJob();
        await runJob();
        await runJob(daysAfter(NOW, 1));

        expect(emailHandler.sendPlatformPaymentFailedEmail).toHaveBeenCalledOnce();
      });

      it('should send no payment-failed email to a trainer whose payments are up to date', async () => {
        seedTrainer(world, { subscription: { tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID } });

        await runJob();

        expect(emailHandler.sendPlatformPaymentFailedEmail).not.toHaveBeenCalled();
      });
    });

    describe('downgraded', () => {
      it('should send one downgraded email when the past-due grace period ends', async () => {
        const { email } = seedTrainer(world, {
          subscription: {
            tier: PRO,
            status: PAST_DUE,
            pastDueSince: daysBefore(NOW, PAST_DUE_GRACE_DAYS + 0.1),
            asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          },
        });

        await runJob();

        expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
        expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledWith(expect.objectContaining({ to: email }));
      });

      it('should not repeat the downgraded email when the job runs again', async () => {
        seedTrainer(world, {
          subscription: {
            tier: PRO,
            status: PAST_DUE,
            pastDueSince: daysBefore(NOW, PAST_DUE_GRACE_DAYS + 0.1),
            asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          },
        });

        await runJob();
        await runJob();
        await runJob(daysAfter(NOW, 1));

        expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
      });

      it('should send no downgraded email to a trainer who keeps the plan', async () => {
        seedTrainer(world, { subscription: { tier: PRO, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID } });

        await runJob();

        expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
      });
    });
  });

  describe('with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
    });

    it('should not end the beta', async () => {
      const { trainerId } = seedTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should send no email and call Asaas for nothing', async () => {
      seedTrainer(world, { key: 'a', subscription: { tier: BETA } });
      seedTrainer(world, {
        key: 'b',
        subscription: {
          tier: FREE,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: daysBefore(NOW, 3),
        },
      });

      await runJob(daysBefore(BETA_END, 14));

      expect(emailHandler.sendPlatformBetaEndingEmail).not.toHaveBeenCalled();
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });
});
