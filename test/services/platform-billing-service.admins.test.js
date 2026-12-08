import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  BETA_NOTICE_DAYS,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TRIAL_NOTICE_DAYS,
  TRIAL_TIER,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  createBillingEmailHandler,
  createLogger,
  restoreBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins, seedAdminTrainer, seedPlainTrainer } from '../helpers/platform-billing-admins.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const AFTER_BETA_END = new Date(BETA_END.getTime() + DAY_MS);
const DAYS_PAST_GRACE = PAST_DUE_GRACE_DAYS + 3;
const [TRIAL_NOTICE_DAYS_LEFT] = TRIAL_NOTICE_DAYS;
const BETA_NOTICE_DAYS_LEFT = BETA_NOTICE_DAYS.at(-1);

// Builds a date `days` before the reference instant (fractions allowed).
function daysBefore(reference, days) {
  return new Date(reference.getTime() - days * DAY_MS);
}

// Builds a date `days` after the reference instant (fractions allowed).
function daysAfter(reference, days) {
  return new Date(reference.getTime() + days * DAY_MS);
}

describe('runPlatformBillingJob with PLATFORM_BILLING_ENABLED=admins', () => {
  let world;
  let emailHandler;

  const runJob = (now = NOW) =>
    runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient: vi.fn(), emailHandler, logger: createLogger() });

  const subscriptionOf = (trainerId) => world.row('platformSubscription', { trainerId });

  const sentEmails = () => Object.values(emailHandler).flatMap((send) => send.mock.calls.map(([args]) => args.to));

  beforeEach(() => {
    world = createBillingWorld();
    emailHandler = createBillingEmailHandler();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBillingForAdmins({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should run, answering the summary of its steps', async () => {
    await expect(runJob()).resolves.not.toBeNull();
  });

  describe('expired trials', () => {
    const expiredTrial = { tier: TRIAL_TIER, status: TRIALING, trialEndsAt: daysBefore(NOW, 0.5) };

    it('should end the expired trial of an admin trainer', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: expiredTrial });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE });
    });

    it('should leave the expired trial of a trainer who is not an admin untouched', async () => {
      seedAdminTrainer(world, { subscription: expiredTrial });
      const { trainerId } = seedPlainTrainer(world, { subscription: expiredTrial });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: TRIAL_TIER, status: TRIALING });
    });
  });

  describe('past-due grace', () => {
    const longPastDue = (key) => ({
      tier: PRO,
      status: PAST_DUE,
      pastDueSince: daysBefore(NOW, DAYS_PAST_GRACE),
      asaasSubscriptionId: `sub_admins_job_${key}`,
    });

    it('should downgrade an admin trainer past the grace period', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: longPastDue('admin') });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: FREE, status: ACTIVE });
    });

    it('should leave a non-admin trainer past the grace period untouched and keep their Asaas subscription', async () => {
      seedAdminTrainer(world, { subscription: longPastDue('admin') });
      const { trainerId } = seedPlainTrainer(world, { subscription: longPastDue('plain') });

      await runJob();

      expect(subscriptionOf(trainerId)).toMatchObject({ tier: PRO, status: PAST_DUE, asaasSubscriptionId: 'sub_admins_job_plain' });
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), 'sub_admins_job_plain');
    });
  });

  describe('beta end', () => {
    it('should end the beta of an admin trainer once BETA_END_DATE has passed', async () => {
      const { trainerId } = seedAdminTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId).tier).toBe(FREE);
    });

    it('should keep a non-admin trainer on BETA after BETA_END_DATE', async () => {
      seedAdminTrainer(world, { subscription: { tier: BETA } });
      const { trainerId } = seedPlainTrainer(world, { subscription: { tier: BETA } });

      await runJob(AFTER_BETA_END);

      expect(subscriptionOf(trainerId).tier).toBe(BETA);
    });
  });

  describe('emails', () => {
    it('should send the trial-ending email only to the admin trainer', async () => {
      const trialEnding = { tier: TRIAL_TIER, status: TRIALING, trialEndsAt: daysAfter(NOW, TRIAL_NOTICE_DAYS_LEFT) };
      const admin = seedAdminTrainer(world, { subscription: trialEnding });
      seedPlainTrainer(world, { subscription: trialEnding });

      await runJob();

      expect(sentEmails()).toEqual([admin.email]);
    });

    it('should send the beta-ending email only to the admin trainer', async () => {
      const admin = seedAdminTrainer(world, { subscription: { tier: BETA } });
      seedPlainTrainer(world, { subscription: { tier: BETA } });

      await runJob(daysBefore(BETA_END, BETA_NOTICE_DAYS_LEFT));

      expect(sentEmails()).toEqual([admin.email]);
    });

    it('should record no notification for the trainer who is not an admin', async () => {
      seedAdminTrainer(world, { subscription: { tier: BETA } });
      const plain = seedPlainTrainer(world, { subscription: { tier: BETA } });

      await runJob(daysBefore(BETA_END, BETA_NOTICE_DAYS_LEFT));

      expect(world.rows('platformBillingNotification', { trainerId: plain.trainerId })).toEqual([]);
    });
  });
});
