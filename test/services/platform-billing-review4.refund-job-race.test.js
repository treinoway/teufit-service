import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { prismaWithWriteAfterFirstRead } from '../helpers/platform-billing-review3-world.js';
import { createSpyPrisma } from '../helpers/platform-billing-review4-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  HOUR_MS,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  firstChargeOf,
  mostRecentlyActiveIds,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const PERIOD_START_DAY_AFTERNOON = new Date(PAID_PERIOD_START.getTime() + 15 * HOUR_MS);

describe('asaas-webhook-service: refund racing the job that starts the paid plan of a BETA row (review round 4)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const runJob = () =>
    runPlatformBillingJob(world.prisma, {
      now: PERIOD_START_DAY_AFTERNOON,
      asaasConfig: ASAAS_CONFIG,
      httpClient,
      emailHandler: createBillingEmailHandler(),
      logger: createLogger(),
    });

  const revokeWith = (prisma, event) =>
    handleWebhookEvent(
      prisma,
      { event, payment: firstChargeOf(trainerId, { status: REFUNDED }) },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  const prismaWhoseReadIsFollowedByTheJob = () => prismaWithWriteAfterFirstRead(world, () => runJob());

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PERIOD_START_DAY_AFTERNOON);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling({ betaEndDate: BETA_END_DATE });
    ({ trainerId } = seedTrainer(world, { subscription: betaRowPaidEarly() }));
    world.insert('platformSubscriptionPayment', {
      subscriptionId: storedSubscription().id,
      asaasPaymentId: EARLY_PAYMENT_ID,
      amount: FOUNDER_PRO_MONTHLY,
      status: CONFIRMED,
      dueDate: PAID_PERIOD_START,
      paidAt: PAID_EARLY_AT,
      billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    });
    seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT, PERIOD_START_DAY_AFTERNOON);
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('the job alone (setup check)', () => {
    it('should start the paid plan on the same Asaas subscription', async () => {
      const summary = await runJob();

      expect(summary.betaPlansStarted).toBe(1);
      expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID, pendingTier: null });
    });
  });

  describe.each(REVOKING_EVENTS)('%s read as BETA with a paid plan waiting, then the job starts the plan', (event) => {
    it('should still acknowledge the event', async () => {
      await expect(revokeWith(prismaWhoseReadIsFollowedByTheJob(), event)).resolves.toBe(true);
    });

    it('should not leave the refunded plan running', async () => {
      await revokeWith(prismaWhoseReadIsFollowedByTheJob(), event);

      expect(storedSubscription().tier).not.toBe(PRO);
    });

    it('should move the plan to FREE and release the Asaas link, like a refund of a paid tier', async () => {
      await revokeWith(prismaWhoseReadIsFollowedByTheJob(), event);

      expect(storedSubscription()).toMatchObject({
        tier: FREE,
        status: ACTIVE,
        asaasSubscriptionId: null,
        checkoutPendingSince: null,
        billingCycle: null,
        priceAmount: null,
        pendingTier: null,
      });
    });

    it('should delete the subscription at Asaas', async () => {
      await revokeWith(prismaWhoseReadIsFollowedByTheJob(), event);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
    });

    it('should enforce the FREE cap', async () => {
      await revokeWith(prismaWhoseReadIsFollowedByTheJob(), event);

      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PLAN_LIMITS.FREE.studentCap));
    });
  });

  describe.each(REVOKING_EVENTS)('%s that nothing races (regression guard)', (event) => {
    it('should take the bought plan off the row and keep BETA', async () => {
      await revokeWith(world.prisma, event);

      expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: null, pendingTier: null, priceAmount: null });
    });

    it('should pause no student', async () => {
      await revokeWith(world.prisma, event);

      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });
  });

  describe('with platform billing off', () => {
    it('should only mark the payment row REFUNDED and never touch the subscription, as today', async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      const prisma = createSpyPrisma({
        subscription: storedSubscription(),
        payment: world.row('platformSubscriptionPayment', { asaasPaymentId: EARLY_PAYMENT_ID }),
      });

      await revokeWith(prisma, PAYMENT_REFUNDED);

      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledWith({
        where: { asaasPaymentId: EARLY_PAYMENT_ID },
        data: { status: REFUNDED },
      });
      expect(prisma.platformSubscription.findUnique).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.findFirst).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });
});
