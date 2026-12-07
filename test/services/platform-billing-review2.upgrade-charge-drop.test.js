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
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { AppError } from '../../src/errors/app-error.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PAST_DUE_GRACE_DAYS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  LIST_PRICES,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const TODAY = '2027-01-10';
const PERIOD_START = new Date('2027-01-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-02-01T12:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review2_drop_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review2_drop_1';
const UPGRADE_PAYMENT_ID = 'pay_review2_drop_upgrade';
const CURRENT_PAYMENT_ID = 'pay_review2_drop_current';
const RENEWAL_PAYMENT_ID = 'pay_review2_drop_renewal';
const ASAAS_NOT_FOUND = 404;

// Builds a date `days` before NOW (fractions allowed).
function daysAgo(days) {
  return new Date(NOW.getTime() - days * DAY_MS);
}

// Builds the error the Asaas client throws for a charge Asaas no longer knows.
function chargeNotFoundAtAsaas() {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: `Asaas API returned ${ASAAS_NOT_FOUND}`,
    details: { asaasStatus: ASAAS_NOT_FOUND },
  });
}

const PENDING_UPGRADE = Object.freeze({ pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID });

const PAID_PRO = Object.freeze({
  tier: PRO,
  status: ACTIVE,
  asaasCustomerId: ASAAS_CUSTOMER_ID,
  asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
  billingCycle: MONTHLY,
  priceAmount: LIST_PRICES.PRO.monthly,
  currentPeriodStart: PERIOD_START,
  currentPeriodEnd: PERIOD_END,
});

const ROWS_THE_JOB_MOVES_TO_FREE = [
  ['a PAST_DUE plan beyond the grace period', { ...PAID_PRO, status: PAST_DUE, pastDueSince: daysAgo(PAST_DUE_GRACE_DAYS + 0.1) }],
  ['a cancelled plan whose period is over', { ...PAID_PRO, cancelAtPeriodEnd: true, currentPeriodStart: daysAgo(31), currentPeriodEnd: daysAgo(0.1) }],
  ['a trial that ran out', { tier: DIAMOND, status: TRIALING, trialEndsAt: daysAgo(0.5) }],
];

describe('pending upgrade dropped without payment (review round 2)', () => {
  let world;
  let trainerId;
  let httpClient;
  let emailHandler;
  let logger;
  let flows;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedCurrentPeriodPayment = () => {
    world.insert('platformSubscriptionPayment', {
      subscriptionId: storedSubscription().id,
      asaasPaymentId: CURRENT_PAYMENT_ID,
      amount: LIST_PRICES.PRO.monthly,
      billingType: ASAAS_BILLING_TYPES.PIX,
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      dueDate: PERIOD_START,
      paidAt: PERIOD_START,
    });
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const runJob = () => runPlatformBillingJob(world.prisma, { now: NOW, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });

  const deliver = (event) => handleWebhookEvent(world.prisma, event, logger, { config: ASAAS_CONFIG, httpClient });

  const currentPeriodPayment = () => ({ id: CURRENT_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID, dueDate: '2027-01-01' });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true, id: UPGRADE_PAYMENT_ID });
    enableBilling();
    flows = {
      'the payment of the current period is refunded': () =>
        deliver({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED, payment: currentPeriodPayment() }),
      'the payment of the current period is charged back': () =>
        deliver({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CHARGEBACK_REQUESTED, payment: currentPeriodPayment() }),
      'Asaas reports the subscription as deleted': () =>
        deliver({ event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_DELETED, subscription: { id: ASAAS_SUBSCRIPTION_ID } }),
    };
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_THE_JOB_MOVES_TO_FREE)('billing job on %s with an unpaid upgrade charge', (_label, subscription) => {
    beforeEach(() => {
      seedPlan({ ...subscription, ...PENDING_UPGRADE });
    });

    it('should delete the upgrade charge at Asaas once', async () => {
      await runJob();

      expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
    });

    it('should move the row to FREE with no pending change and no stored charge id', async () => {
      await runJob();

      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should still move the row to FREE when Asaas no longer knows the charge', async () => {
      asaasClient.deletePayment.mockRejectedValue(chargeNotFoundAtAsaas());

      await runJob();

      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });

  it('should delete no charge when the job downgrades a plan with no pending upgrade', async () => {
    seedPlan({ ...PAID_PRO, status: PAST_DUE, pastDueSince: daysAgo(PAST_DUE_GRACE_DAYS + 0.1) });

    await runJob();

    expect(storedSubscription().tier).toBe(FREE);
    expect(asaasClient.deletePayment).not.toHaveBeenCalled();
  });

  describe.each([
    'the payment of the current period is refunded',
    'the payment of the current period is charged back',
    'Asaas reports the subscription as deleted',
  ])('webhook: %s while an upgrade charge is unpaid', (flowName) => {
    beforeEach(() => {
      seedPlan({ ...PAID_PRO, ...PENDING_UPGRADE });
      seedCurrentPeriodPayment();
    });

    it('should delete the upgrade charge at Asaas once', async () => {
      await flows[flowName]();

      expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
    });

    it('should move the row to FREE with no pending change and no stored charge id', async () => {
      await flows[flowName]();

      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should still move the row to FREE when Asaas no longer knows the charge', async () => {
      asaasClient.deletePayment.mockRejectedValue(chargeNotFoundAtAsaas());

      await expect(flows[flowName]()).resolves.toBe(true);

      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
      expect(storedSubscription()).toMatchObject({ tier: FREE, pendingUpgradePaymentId: null });
    });
  });

  describe('webhook: a renewal that already carries the tier of the unpaid upgrade', () => {
    const confirmRenewalOnPlatinum = () => {
      vi.setSystemTime(PERIOD_END);
      return deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: {
          id: RENEWAL_PAYMENT_ID,
          subscription: ASAAS_SUBSCRIPTION_ID,
          customer: ASAAS_CUSTOMER_ID,
          value: LIST_PRICES.PLATINUM.monthly,
          dueDate: '2027-02-01',
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: `tier:${PLATINUM}:trainer:${trainerId}`,
        },
      });
    };

    beforeEach(() => {
      seedPlan({ ...PAID_PRO, ...PENDING_UPGRADE });
    });

    it('should delete the superseded upgrade charge at Asaas once', async () => {
      await confirmRenewalOnPlatinum();

      expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_PAYMENT_ID);
    });

    it('should apply the new tier and clear the stored charge id', async () => {
      await confirmRenewalOnPlatinum();

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, status: ACTIVE, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should still apply the new tier when Asaas no longer knows the charge', async () => {
      asaasClient.deletePayment.mockRejectedValue(chargeNotFoundAtAsaas());

      await expect(confirmRenewalOnPlatinum()).resolves.toBe(true);

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should delete no charge for a renewal of a plan with no pending upgrade', async () => {
      await world.prisma.platformSubscription.updateMany({ where: { trainerId }, data: { pendingTier: null, pendingUpgradePaymentId: null } });

      await deliver({
        event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED,
        payment: {
          id: RENEWAL_PAYMENT_ID,
          subscription: ASAAS_SUBSCRIPTION_ID,
          customer: ASAAS_CUSTOMER_ID,
          value: LIST_PRICES.PRO.monthly,
          dueDate: TODAY,
          billingType: ASAAS_BILLING_TYPES.PIX,
          externalReference: `tier:${PRO}:trainer:${trainerId}`,
        },
      });

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE });
      expect(asaasClient.deletePayment).not.toHaveBeenCalled();
    });
  });
});
