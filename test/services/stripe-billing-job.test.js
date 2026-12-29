import { describe, it, expect, beforeEach, afterEach } from 'vitest';

import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, seedStripePaidTrainer, stripeIdsOf } from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PAST_DUE_SINCE = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_START = new Date(NOW.getTime() - 12 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 18 * DAY_MS);
const ABANDONED_SINCE = new Date(NOW.getTime() - 2 * DAY_MS);
const ASAAS_ONLY_STEPS = ['abandonedCheckouts', 'pixChargeAvailableNotices', 'pixDueSoonNotices'];

// Lists the Stripe fake calls of every method (the job must not touch Stripe for these rows).
function stripeCallCount(stripe) {
  return [
    stripe.subscriptions.retrieve,
    stripe.subscriptions.update,
    stripe.subscriptions.cancel,
    stripe.checkout.sessions.expire,
    stripe.refunds.create,
  ].reduce((total, method) => total + method.mock.calls.length, 0);
}

describe('runPlatformBillingJob with Stripe subscriptions', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;

  const run = (now = NOW) => runPlatformBillingJob(world.prisma, { now, stripe, emailHandler, logger });
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    world = createBillingWorld();
    stripe = createStripeFake();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('a Stripe subscription past due beyond the 7-day grace (criterion 11)', () => {
    let paid;

    beforeEach(() => {
      paid = seedStripePaidTrainer(world, stripe, {
        tier: PRO,
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        subscription: { status: PAST_DUE, pastDueSince: PAST_DUE_SINCE },
      });
    });

    it('should not be downgraded by the job: Stripe owns the retries and the final cancel', async () => {
      await run();

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, status: PAST_DUE, pastDueSince: PAST_DUE_SINCE, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
    });

    it('should send the PAYMENT_FAILED email once over two runs', async () => {
      await run();
      await run(new Date(NOW.getTime() + 60 * 60 * 1000));

      expect(storedRow(paid.trainerId).tier).toBe(PRO);
      expect(emailHandler.sendPlatformPaymentFailedEmail).toHaveBeenCalledOnce();
    });
  });

  describe('a Stripe subscription cancelled at the end of a period that is over', () => {
    it('should be left for customer.subscription.deleted: no downgrade and no email from the job', async () => {
      const paid = seedStripePaidTrainer(world, stripe, {
        key: 'ended',
        tier: PRO,
        periodStart: new Date(NOW.getTime() - 31 * DAY_MS),
        periodEnd: new Date(NOW.getTime() - 60 * 60 * 1000),
        subscription: { cancelAtPeriodEnd: true },
      });

      await run();

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
    });
  });

  describe('an open Stripe checkout older than a day (criterion 6)', () => {
    let trainer;

    beforeEach(() => {
      const ids = stripeIdsOf('open');
      trainer = seedTrainer(world, {
        key: 'open',
        subscription: { tier: FREE, stripeCustomerId: ids.customerId, stripeCheckoutSessionId: ids.checkoutSessionId, checkoutPendingSince: ABANDONED_SINCE },
      });
    });

    it('should be left to Stripe (the session expires and checkout.session.expired clears it)', async () => {
      await run();

      expect(storedRow(trainer.trainerId)).toMatchObject({ checkoutPendingSince: ABANDONED_SINCE, stripeCheckoutSessionId: stripeIdsOf('open').checkoutSessionId });
      expect(stripeCallCount(stripe)).toBe(0);
    });

    it('should no longer run the Asaas-only steps (abandoned checkouts, Pix reminders)', async () => {
      const summary = await run();

      for (const step of ASAAS_ONLY_STEPS) expect(summary).not.toHaveProperty(step);
    });
  });
});
