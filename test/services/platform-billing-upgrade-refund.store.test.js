import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-checkout-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_MINIMUM_CHARGE,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  HOUR_MS,
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  NO_UPGRADE_TO_UNDO,
  OLDER_UPGRADE_PAYMENT_ID,
  PERIOD_END,
  UPGRADED_AT,
  UPGRADE_PAYMENT_ID,
  createUpgradeSpyPrisma,
  paidPlanRow,
  rowAfterPaidUpgrade,
  rowAwaitingUpgradeCharge,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { PAYMENT_CONFIRMED, PAYMENT_RECEIVED } = ASAAS_WEBHOOK_EVENTS;
const CONFIRMING_EVENTS = [PAYMENT_CONFIRMED, PAYMENT_RECEIVED];
const UPGRADE_PATHS = [
  [STARTER, PRO],
  [STARTER, DIAMOND],
  [PRO, DIAMOND],
];
const ANOTHER_CHARGE_ID = 'pay_upgrade_refund_not_the_pending_one';
const NEW_UPGRADE_CHARGE_ID = 'pay_upgrade_refund_created_now';
const AN_HOUR_BEFORE_THE_PERIOD_ENDS = new Date(PERIOD_END.getTime() - HOUR_MS);

describe('asaas-webhook-service + platform-checkout-service: what an applied upgrade remembers (upgrade refund)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const deliver = (event, payment) => handleWebhookEvent(world.prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const upgradeTo = (tier) => changeBillingTier(world.prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(UPGRADED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
    asaasClient.createPayment.mockResolvedValue({ id: NEW_UPGRADE_CHARGE_ID, invoiceUrl: null });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'qr', payload: 'pix' });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(CONFIRMING_EVENTS)('%s of the stored upgrade charge', (event) => {
    beforeEach(() => {
      seedPlan(rowAwaitingUpgradeCharge());
    });

    it('should store the tier the plan had before the upgrade', async () => {
      await deliver(event, upgradeChargeOf(trainerId));

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, upgradedFromTier: PRO });
    });

    it('should store the Asaas id of the charge that paid for the upgrade', async () => {
      await deliver(event, upgradeChargeOf(trainerId));

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, upgradePaymentIds: [UPGRADE_PAYMENT_ID] });
    });

    it('should still flip the tier, the price and clear the pending change (regression guard)', async () => {
      await deliver(event, upgradeChargeOf(trainerId));

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        priceAmount: LIST_PRICES.DIAMOND.monthly,
        pendingTier: null,
        pendingUpgradePaymentId: null,
      });
    });
  });

  describe.each(UPGRADE_PATHS)('paid upgrade from %s to %s', (from, to) => {
    it('should remember the tier before the upgrade and its charge', async () => {
      seedPlan(rowAwaitingUpgradeCharge({ from, to }));

      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId, { tier: to }));

      expect(storedSubscription()).toMatchObject({ tier: to, upgradedFromTier: from, upgradePaymentIds: [UPGRADE_PAYMENT_ID] });
    });
  });

  describe('second paid upgrade in the same period', () => {
    it('should keep the tier and price before the first upgrade and add the newest charge', async () => {
      seedPlan(
        rowAfterPaidUpgrade({
          from: STARTER,
          to: PRO,
          paymentId: OLDER_UPGRADE_PAYMENT_ID,
          pendingTier: DIAMOND,
          pendingUpgradePaymentId: UPGRADE_PAYMENT_ID,
        }),
      );

      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId, { tier: DIAMOND }));

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        upgradedFromTier: STARTER,
        upgradedFromPrice: LIST_PRICES.STARTER.monthly,
        upgradePaymentIds: [OLDER_UPGRADE_PAYMENT_ID, UPGRADE_PAYMENT_ID],
      });
    });
  });

  describe('confirmed upgrade charge that is not applied (regression guards)', () => {
    it('should remember nothing for a charge that is not the one of the pending change', async () => {
      seedPlan(rowAwaitingUpgradeCharge());

      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId, { id: ANOTHER_CHARGE_ID }));

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: DIAMOND, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep the upgrade already remembered when a later upgrade charge is refused', async () => {
      seedPlan(rowAfterPaidUpgrade({ from: STARTER, to: PRO, paymentId: OLDER_UPGRADE_PAYMENT_ID }));

      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId, { tier: DIAMOND }));

      expect(storedSubscription()).toMatchObject({ tier: PRO, upgradedFromTier: STARTER, upgradePaymentIds: [OLDER_UPGRADE_PAYMENT_ID] });
    });
  });

  describe('upgrade applied without a charge (prorated difference below the Asaas minimum)', () => {
    beforeEach(() => {
      vi.setSystemTime(AN_HOUR_BEFORE_THE_PERIOD_ENDS);
    });

    it('should apply the upgrade at once with nothing to pay (setup check)', async () => {
      seedPlan(paidPlanRow(PRO));

      const answer = await upgradeTo(DIAMOND);

      expect(answer).toMatchObject({ tier: DIAMOND, pendingTier: null, amount: 0 });
      expect(answer.amount).toBeLessThan(ASAAS_MINIMUM_CHARGE);
      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should remember no upgrade to undo', async () => {
      seedPlan(paidPlanRow(PRO));

      await upgradeTo(DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep an earlier paid upgrade of the same period and add no charge', async () => {
      seedPlan(rowAfterPaidUpgrade({ from: STARTER, to: PRO, paymentId: OLDER_UPGRADE_PAYMENT_ID }));

      await upgradeTo(DIAMOND);

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        upgradedFromTier: STARTER,
        upgradedFromPrice: LIST_PRICES.STARTER.monthly,
        upgradePaymentIds: [OLDER_UPGRADE_PAYMENT_ID],
      });
    });
  });

  describe('upgrade whose prorated charge was created and is still unpaid (regression guard)', () => {
    it('should remember no upgrade to undo before the charge is paid', async () => {
      seedPlan(paidPlanRow(PRO));

      await upgradeTo(DIAMOND);

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        pendingTier: DIAMOND,
        pendingUpgradePaymentId: NEW_UPGRADE_CHARGE_ID,
        ...NO_UPGRADE_TO_UNDO,
      });
    });
  });

  describe('with platform billing off', () => {
    const SUBSCRIPTION_ROW_ID = 'platsub-a';
    const TRAINER_ID = 'trainer-a';
    let prisma;

    beforeEach(() => {
      setBillingConfig({ enabled: false });
      prisma = createUpgradeSpyPrisma({ subscription: { id: SUBSCRIPTION_ROW_ID, trainerId: TRAINER_ID, ...rowAwaitingUpgradeCharge() } });
      prisma.platformSubscriptionPayment.findUnique.mockResolvedValue(null);
    });

    it('should write the applied upgrade exactly as today, without the new columns', async () => {
      await expect(
        handleWebhookEvent(prisma, { event: PAYMENT_CONFIRMED, payment: upgradeChargeOf(TRAINER_ID) }, logger, { config: ASAAS_CONFIG, httpClient }),
      ).resolves.toBe(true);

      expect(prisma.platformSubscription.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscription.updateMany).toHaveBeenCalledWith({
        where: {
          id: SUBSCRIPTION_ROW_ID,
          asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
          checkoutPendingSince: null,
          tier: PRO,
          pendingTier: DIAMOND,
          pendingUpgradePaymentId: UPGRADE_PAYMENT_ID,
        },
        data: { tier: DIAMOND, pendingTier: null, pendingUpgradePaymentId: null, priceAmount: LIST_PRICES.DIAMOND.monthly },
      });
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
    });

    it('should record the confirmed charge exactly as today', async () => {
      await handleWebhookEvent(prisma, { event: PAYMENT_CONFIRMED, payment: upgradeChargeOf(TRAINER_ID) }, logger, { config: ASAAS_CONFIG, httpClient });

      expect(prisma.platformSubscriptionPayment.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscriptionPayment.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { asaasPaymentId: UPGRADE_PAYMENT_ID },
          update: { status: ASAAS_PAYMENT_STATUSES.CONFIRMED, paidAt: UPGRADED_AT },
        }),
      );
    });
  });
});
