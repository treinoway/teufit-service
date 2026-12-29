import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { PLAN_LIMITS, PLATFORM_BILLING_EVENTS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  createStripeFake,
  seedStripePaidTrainer,
  stripeCheckoutSession,
  stripeEvent,
  stripeIdsOf,
  stripeSubscription,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const TRIAL_END = new Date('2027-03-17T12:00:00.000Z');
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 31 * DAY_MS);
const STUDENT_COUNT = 5;

describe('handleStripeEvent', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;

  const handle = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler, logger });
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    stripe = createStripeFake();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('customer.subscription.deleted at the end of a cancelled period (criterion 9)', () => {
    let paid;
    let deletedEvent;

    beforeEach(() => {
      paid = seedStripePaidTrainer(world, stripe, { tier: PRO, founder: true, periodStart: PERIOD_START, periodEnd: NOW, subscription: { cancelAtPeriodEnd: true } });
      for (let index = 0; index < STUDENT_COUNT; index += 1) seedStudent(world, paid.trainerId, `student-${index}`, { lastWorkoutAt: new Date(NOW.getTime() - index * DAY_MS) });
      const canceled = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), status: 'canceled' };
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, canceled);
      deletedEvent = stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, canceled);
    });

    it('should move the plan to FREE', async () => {
      await handle(deletedEvent);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false, stripeSubscriptionId: null, billingCycle: null, priceAmount: null });
    });

    it('should email PLAN_DOWNGRADED to the trainer', async () => {
      await handle(deletedEvent);

      expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
      expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledWith(expect.objectContaining({ to: paid.email }));
      expect(world.rows('platformBillingNotification', { trainerId: paid.trainerId, event: PLATFORM_BILLING_EVENTS.PLAN_DOWNGRADED })).toHaveLength(1);
    });

    it('should email once when the same event is delivered again', async () => {
      await handle(deletedEvent);
      await handle(deletedEvent);

      expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
    });

    it('should email once when Stripe sends a second deletion event for the same subscription', async () => {
      await handle(deletedEvent);
      await handle(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, deletedEvent.data.object));

      expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
    });

    it('should enforce the FREE student cap', async () => {
      await handle(deletedEvent);

      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(PLAN_LIMITS.FREE.studentCap);
    });

    it('should open no founder window for a founder whose subscription ended', async () => {
      await handle(deletedEvent);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: FREE, founderPricing: false, founderEligibleUntil: null });
    });

    it('should record the event as processed, with its type', async () => {
      await handle(deletedEvent);

      expect(world.rows('stripeWebhookEvent')).toEqual([expect.objectContaining({ id: deletedEvent.id, type: STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED })]);
    });

    it('should not ask Stripe again for an event already processed', async () => {
      await handle(deletedEvent);
      stripe.subscriptions.retrieve.mockClear();

      await handle(deletedEvent);

      expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
    });
  });

  describe('customer.subscription.deleted of a BETA trial the trainer already cancelled', () => {
    it('should leave BETA alone and send no email', async () => {
      const ids = stripeIdsOf('beta');
      const beta = seedTrainer(world, { key: 'beta', subscription: { tier: BETA, status: ACTIVE, stripeCustomerId: ids.customerId } });
      const canceled = stripeSubscription({ id: ids.stripeSubscriptionId, customer: ids.customerId, tier: PRO, founder: true, status: 'canceled', periodStart: NOW, periodEnd: TRIAL_END, trainerId: beta.trainerId });
      stripe.state.subscriptions.set(ids.stripeSubscriptionId, canceled);

      await handle(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, canceled));

      expect(storedRow(beta.trainerId)).toMatchObject({ tier: BETA, status: ACTIVE });
      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
      expect(world.rows('stripeWebhookEvent')).toHaveLength(1);
    });
  });

  describe('the hourly job and customer.subscription.deleted at the end of a cancelled period', () => {
    it('should send PLAN_DOWNGRADED exactly once, from the webhook, when the job runs before and after it', async () => {
      const paid = seedStripePaidTrainer(world, stripe, { key: 'end', tier: PRO, periodStart: PERIOD_START, periodEnd: new Date(NOW.getTime() - 60 * 1000), subscription: { cancelAtPeriodEnd: true } });
      const canceled = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), status: 'canceled' };
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, canceled);
      const runJob = () => runPlatformBillingJob(world.prisma, { now: NOW, stripe, emailHandler, logger });

      await runJob();
      const tierBeforeWebhook = storedRow(paid.trainerId).tier;
      await handle(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, canceled));
      await runJob();

      expect(tierBeforeWebhook).toBe(PRO);
      expect(storedRow(paid.trainerId).tier).toBe(FREE);
      expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
    });
  });

  describe('an event that must be retried', () => {
    it('should reject, record nothing and keep the row when the session arrives before the checkout row is saved', async () => {
      const ids = stripeIdsOf('early');
      const trainer = seedTrainer(world, { key: 'early', subscription: { tier: FREE, stripeCustomerId: ids.customerId, checkoutPendingSince: new Date(NOW.getTime() - 1000) } });
      const event = stripeEvent(
        STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED,
        stripeCheckoutSession({ id: ids.checkoutSessionId, subscription: ids.stripeSubscriptionId, customer: ids.customerId, trainerId: trainer.trainerId }),
      );

      await expect(handle(event)).rejects.toBeDefined();
      expect(world.rows('stripeWebhookEvent')).toEqual([]);
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, stripeSubscriptionId: null });
    });
  });
});
