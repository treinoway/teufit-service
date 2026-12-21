import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { createCheckout } from '../../src/services/asaas-subscription-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { buildPlanBillingFields, buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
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
  VALID_CPF,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  ASAAS_CUSTOMER_ID,
  ASAAS_SUBSCRIPTION_ID,
  NO_UPGRADE_TO_UNDO,
  OLDER_UPGRADE_PAYMENT_ID,
  PERIOD_END,
  REFUNDED_AT,
  RENEWAL_DAY,
  RENEWAL_PAYMENT_ID,
  UPGRADE_PAYMENT_ID,
  createUpgradeSpyPrisma,
  periodChargeOf,
  rowAfterPaidUpgrade,
  seedPeriodAndUpgradeCharges,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const {
  PAYMENT_CONFIRMED,
  PAYMENT_RECEIVED,
  PAYMENT_REFUNDED,
  PAYMENT_CHARGEBACK_REQUESTED,
  SUBSCRIPTION_DELETED,
  SUBSCRIPTION_INACTIVATED,
} = ASAAS_WEBHOOK_EVENTS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const NEW_CHECKOUT_SUBSCRIPTION_ID = 'sub_upgrade_refund_new_checkout';
const INTERNAL_COLUMNS = ['upgradedFromTier', 'upgradedFromPrice', 'upgradePaymentIds'];

// Builds a date `days` before the given instant (fractions allowed).
function daysBefore(instant, days) {
  return new Date(instant.getTime() - days * DAY_MS);
}

const ROWS_THE_JOB_MOVES_TO_FREE = [
  ['a PAST_DUE plan beyond the grace period', { status: PAST_DUE, pastDueSince: daysBefore(REFUNDED_AT, PAST_DUE_GRACE_DAYS + 0.1) }],
  [
    'a cancelled plan whose period is over',
    { cancelAtPeriodEnd: true, currentPeriodStart: daysBefore(REFUNDED_AT, 31), currentPeriodEnd: daysBefore(REFUNDED_AT, 0.1) },
  ],
];

describe('platform billing: when the remembered upgrade is forgotten and what a refund may not touch (upgrade refund)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedUpgradedPlan = (overrides = {}) => {
    seedPlan(rowAfterPaidUpgrade(overrides));
    seedPeriodAndUpgradeCharges(world, trainerId);
  };

  const deliver = (event) => handleWebhookEvent(world.prisma, event, logger, { config: ASAAS_CONFIG, httpClient });

  const runJob = () =>
    runPlatformBillingJob(world.prisma, {
      now: REFUNDED_AT,
      asaasConfig: ASAAS_CONFIG,
      httpClient,
      emailHandler: createBillingEmailHandler(),
      logger,
    });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(REFUNDED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('confirmed renewal of the subscription (a new period at the upgraded price)', () => {
    const confirmRenewal = (event) => {
      vi.setSystemTime(PERIOD_END);
      return deliver({
        event,
        payment: periodChargeOf(trainerId, { id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY, status: CONFIRMED }),
      });
    };

    beforeEach(() => {
      seedUpgradedPlan();
    });

    it.each([PAYMENT_CONFIRMED, PAYMENT_RECEIVED])('should forget the upgrade on %s', async (event) => {
      await confirmRenewal(event);

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: ACTIVE, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep the upgraded tier when the old upgrade charge is refunded after the renewal', async () => {
      await confirmRenewal(PAYMENT_CONFIRMED);
      const renewed = storedSubscription();

      await deliver({ event: PAYMENT_REFUNDED, payment: upgradeChargeOf(trainerId, { status: REFUNDED }) });

      expect(renewed).toMatchObject(NO_UPGRADE_TO_UNDO);
      expect(storedSubscription()).toEqual(renewed);
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe.each(ROWS_THE_JOB_MOVES_TO_FREE)('billing job on %s that still remembers a paid upgrade', (_label, overrides) => {
    it('should move the row to FREE and forget the upgrade', async () => {
      seedUpgradedPlan(overrides);

      await runJob();

      expect(storedSubscription()).toMatchObject({ tier: FREE, ...NO_UPGRADE_TO_UNDO });
    });
  });

  describe.each(REVOKING_EVENTS)('%s of the payment of the running period on a plan that remembers a paid upgrade', (event) => {
    const revokePeriodPayment = () => deliver({ event, payment: periodChargeOf(trainerId, { status: REFUNDED }) });

    beforeEach(() => {
      seedUpgradedPlan();
    });

    it('should still move the plan to FREE and release the Asaas link (regression guard)', async () => {
      await revokePeriodPayment();

      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null, priceAmount: null });
    });

    it('should still delete the subscription at Asaas (regression guard)', async () => {
      await revokePeriodPayment();

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    });

    it('should forget the upgrade on the FREE row', async () => {
      await revokePeriodPayment();

      expect(storedSubscription()).toMatchObject({ tier: FREE, ...NO_UPGRADE_TO_UNDO });
    });

    it('should not bring the previous tier back when the upgrade charge is refunded afterwards', async () => {
      await revokePeriodPayment();
      const onFree = storedSubscription();

      await deliver({ event: PAYMENT_REFUNDED, payment: upgradeChargeOf(trainerId, { status: REFUNDED }) });

      expect(storedSubscription()).toMatchObject({ tier: FREE, asaasSubscriptionId: null });
      expect(storedSubscription().tier).toBe(onFree.tier);
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe.each([SUBSCRIPTION_DELETED, SUBSCRIPTION_INACTIVATED])('%s on a plan that remembers a paid upgrade and whose period is over', (event) => {
    it('should move the row to FREE and forget the upgrade', async () => {
      seedUpgradedPlan({ currentPeriodStart: daysBefore(REFUNDED_AT, 31), currentPeriodEnd: daysBefore(REFUNDED_AT, 0.1) });

      await deliver({ event, subscription: { id: ASAAS_SUBSCRIPTION_ID } });

      expect(storedSubscription()).toMatchObject({ tier: FREE, ...NO_UPGRADE_TO_UNDO });
    });
  });

  describe('admin tier grant on a plan that remembers a paid upgrade', () => {
    beforeEach(() => {
      seedUpgradedPlan({ from: STARTER, to: PRO });
    });

    it.each([DIAMOND, STARTER, FREE])('should forget the upgrade when the admin grants %s', async (tier) => {
      await setTrainerTier(world.prisma, { trainerId, tier });

      expect(storedSubscription()).toMatchObject({ tier, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep the granted tier when the upgrade charge is refunded afterwards', async () => {
      await setTrainerTier(world.prisma, { trainerId, tier: DIAMOND });

      await deliver({ event: PAYMENT_REFUNDED, payment: upgradeChargeOf(trainerId, { tier: PRO, status: REFUNDED }) });

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe('new checkout on a row that still carries the columns of an old upgrade', () => {
    it('should forget the upgrade when the checkout is linked to the row', async () => {
      seedPlan({
        tier: FREE,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        cpfCnpj: VALID_CPF,
        pendingUpgradePaymentId: null,
        upgradedFromTier: PRO,
        upgradedFromPrice: LIST_PRICES.PRO.monthly,
        upgradePaymentIds: [UPGRADE_PAYMENT_ID],
      });
      asaasClient.createSubscription.mockResolvedValue({ id: NEW_CHECKOUT_SUBSCRIPTION_ID });
      asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });

      await createCheckout(world.prisma, ASAAS_CONFIG, httpClient, {
        trainerId,
        tier: PRO,
        billingType: ASAAS_BILLING_TYPES.PIX,
        billingCycle: ASAAS_CYCLES.MONTHLY,
        cpfCnpj: VALID_CPF,
      });

      expect(storedSubscription()).toMatchObject({ asaasSubscriptionId: NEW_CHECKOUT_SUBSCRIPTION_ID, ...NO_UPGRADE_TO_UNDO });
    });
  });

  describe.each(REVOKING_EVENTS)('%s of an upgrade charge the row does not remember (regression guards)', (event) => {
    const revokeUpgradeCharge = () => deliver({ event, payment: upgradeChargeOf(trainerId, { status: REFUNDED }) });

    it('should leave a plan with nothing remembered exactly as it was', async () => {
      seedUpgradedPlan(NO_UPGRADE_TO_UNDO);
      const before = storedSubscription();

      await expect(revokeUpgradeCharge()).resolves.toBe(true);

      expect(storedSubscription()).toEqual(before);
    });

    it('should leave a plan that remembers a different upgrade charge exactly as it was', async () => {
      seedUpgradedPlan({ from: STARTER, to: DIAMOND, paymentId: OLDER_UPGRADE_PAYMENT_ID });
      const before = storedSubscription();

      await revokeUpgradeCharge();

      expect(storedSubscription()).toEqual(before);
    });

    it('should neither reprice nor delete the Asaas subscription', async () => {
      seedUpgradedPlan(NO_UPGRADE_TO_UNDO);

      await revokeUpgradeCharge();

      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });
  });

  describe('PAYMENT_REFUNDED of an upgrade charge the row does not remember (regression guard)', () => {
    it('should still mark the stored payment REFUNDED', async () => {
      seedUpgradedPlan(NO_UPGRADE_TO_UNDO);

      await deliver({ event: PAYMENT_REFUNDED, payment: upgradeChargeOf(trainerId, { status: REFUNDED }) });

      expect(storedPayment(UPGRADE_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
    });
  });

  describe('with platform billing off (regression guards)', () => {
    const SUBSCRIPTION_ROW_ID = 'platsub-a';
    const TRAINER_ID = 'trainer-a';
    let prisma;

    const deliverOff = (event) =>
      handleWebhookEvent(prisma, { event, payment: upgradeChargeOf(TRAINER_ID, { status: REFUNDED }) }, logger, { config: ASAAS_CONFIG, httpClient });

    beforeEach(() => {
      setBillingConfig({ enabled: false });
      prisma = createUpgradeSpyPrisma({
        subscription: { id: SUBSCRIPTION_ROW_ID, trainerId: TRAINER_ID, ...rowAfterPaidUpgrade() },
        payment: { id: 'payment-row-1', subscriptionId: SUBSCRIPTION_ROW_ID, asaasPaymentId: UPGRADE_PAYMENT_ID, status: CONFIRMED },
      });
    });

    it('should only mark the payment row REFUNDED on PAYMENT_REFUNDED, as today', async () => {
      await expect(deliverOff(PAYMENT_REFUNDED)).resolves.toBe(true);

      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscriptionPayment.updateMany).toHaveBeenCalledWith({
        where: { asaasPaymentId: UPGRADE_PAYMENT_ID },
        data: { status: REFUNDED },
      });
    });

    it('should neither read nor write the subscription on PAYMENT_REFUNDED', async () => {
      await deliverOff(PAYMENT_REFUNDED);

      expect(prisma.platformSubscription.findFirst).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.findUnique).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
      expect(prisma.platformSubscriptionPayment.findUnique).not.toHaveBeenCalled();
      expect(prisma.trainerStudent.updateMany).not.toHaveBeenCalled();
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });

    it('should keep treating PAYMENT_CHARGEBACK_REQUESTED as unrecognized and touch nothing', async () => {
      await expect(deliverOff(PAYMENT_CHARGEBACK_REQUESTED)).resolves.toBe(false);

      expect(prisma.platformSubscriptionPayment.updateMany).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe('API payloads of a plan that remembers a paid upgrade (regression guards)', () => {
    beforeEach(() => {
      seedUpgradedPlan();
    });

    it.each(INTERNAL_COLUMNS)('should not expose %s in the platformPlan of GET /me', async (column) => {
      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);

      expect(plan.tier).toBe(DIAMOND);
      expect(JSON.stringify(plan)).not.toContain(column);
    });

    it.each(INTERNAL_COLUMNS)('should not expose %s in the billing fields of GET /trainer/platform-plan', async (column) => {
      const billingFields = await buildPlanBillingFields(world.prisma, storedSubscription());

      expect(billingFields.priceAmount).toBe(LIST_PRICES.DIAMOND.monthly);
      expect(JSON.stringify(billingFields)).not.toContain(column);
    });

    it('should not expose the Asaas id of the upgrade charge in either payload', async () => {
      const plan = await buildPlatformPlanForMe(world.prisma, trainerId);
      const billingFields = await buildPlanBillingFields(world.prisma, storedSubscription());

      expect(JSON.stringify([plan, billingFields])).not.toContain(UPGRADE_PAYMENT_ID);
    });
  });
});
