import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import * as platformPlanConstants from '../../src/constants/platform-plan.js';
import { undoRefundedUpgrade } from '../../src/services/platform-refund-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { changeBillingTier } from '../../src/services/platform-checkout-service.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  FOUNDER_DISCOUNT_PERCENT,
  FOUNDER_PRICES,
  LIST_PRICES,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  NO_UPGRADE_TO_UNDO,
  REFUNDED_AT,
  SECOND_UPGRADE_PAYMENT_ID,
  UPGRADED_AT,
  UPGRADE_CHARGE_AMOUNT,
  UPGRADE_PAYMENT_ID,
  mostRecentStudentIds,
  paidPlanRow,
  rowAfterPaidUpgrade,
  rowAwaitingUpgradeCharge,
  seedActiveStudents,
  seedConfirmedCharge,
  subscriptionReference,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { ASAAS_BILLING_TYPES, ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, ASAAS_WEBHOOK_EVENTS, PLAN_LIMITS, PLATFORM_PLAN_TIERS } =
  platformPlanConstants;
const { FREE, STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { YEARLY } = ASAAS_CYCLES;
const { REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_CONFIRMED, PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const FIRST_UPGRADE_ID = UPGRADE_PAYMENT_ID;
const SECOND_UPGRADE_ID = SECOND_UPGRADE_PAYMENT_ID;
const UNPAID_UPGRADE_CHARGE_ID = 'pay_upgrade_refund_memory_unpaid';
const GRANDFATHERED_PRO_PRICE = 39.9;
const CHANGED_FOUNDER_DISCOUNT_PERCENT = 10;
const STUDENTS_ON_DIAMOND = 45;

// Memory of a plan whose period started on `fromTier` at `fromPrice` and paid the given upgrade charges.
function upgradeMemory(fromTier, fromPrice, paymentIds) {
  return { upgradedFromTier: fromTier, upgradedFromPrice: fromPrice, upgradePaymentIds: paymentIds };
}

// The two charges of the period's paid upgrades (PRO -> PLATINUM, then PLATINUM -> DIAMOND), in the order they were paid.
const BOTH_UPGRADE_CHARGES = [
  ['the first upgrade (PRO -> PLATINUM)', FIRST_UPGRADE_ID, PLATINUM],
  ['the second upgrade (PLATINUM -> DIAMOND)', SECOND_UPGRADE_ID, DIAMOND],
];

describe('platform billing: the upgrade memory survives later changes of the period (upgrade refund, review M2)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedTwiceUpgradedPlan = (overrides = {}) => {
    seedPlan(rowAfterPaidUpgrade({ from: PRO, to: DIAMOND, paymentIds: [FIRST_UPGRADE_ID, SECOND_UPGRADE_ID], ...overrides }));
    seedConfirmedCharge(world, trainerId, { asaasPaymentId: FIRST_UPGRADE_ID, amount: UPGRADE_CHARGE_AMOUNT, dueDate: UPGRADED_AT });
    seedConfirmedCharge(world, trainerId, { asaasPaymentId: SECOND_UPGRADE_ID, amount: UPGRADE_CHARGE_AMOUNT, dueDate: UPGRADED_AT });
  };

  const deliver = (event, payment) => handleWebhookEvent(world.prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const confirmUpgradeCharge = (id, tier) => deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId, { id, tier }));

  const revokeUpgradeCharge = (event, id, tier) => deliver(event, upgradeChargeOf(trainerId, { id, tier, status: REFUNDED }));

  const changeTo = (tier) => changeBillingTier(world.prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const lastSubscriptionUpdate = () => asaasClient.updateSubscription.mock.calls.at(-1);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(UPGRADED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
    asaasClient.createPayment.mockResolvedValue({ id: UNPAID_UPGRADE_CHARGE_ID, invoiceUrl: null });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'qr', payload: 'pix' });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('NO_UPGRADE_TO_UNDO constant', () => {
    it('should clear the from-tier, the from-price and the list of upgrade charges', () => {
      expect(platformPlanConstants.NO_UPGRADE_TO_UNDO).toEqual({ upgradedFromTier: null, upgradedFromPrice: null, upgradePaymentIds: [] });
    });

    it('should no longer carry the single upgradePaymentId column', () => {
      expect(platformPlanConstants.NO_UPGRADE_TO_UNDO).not.toHaveProperty('upgradePaymentId');
    });
  });

  describe('storage of the first paid upgrade of the period', () => {
    it('should store the price the row had before the upgrade, as stored, not recomputed', async () => {
      seedPlan(rowAwaitingUpgradeCharge({ priceAmount: GRANDFATHERED_PRO_PRICE }));

      await confirmUpgradeCharge(FIRST_UPGRADE_ID, PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, ...upgradeMemory(PRO, GRANDFATHERED_PRO_PRICE, [FIRST_UPGRADE_ID]) });
    });

    it('should append the second paid upgrade of the period without touching the from-tier or from-price', async () => {
      seedPlan(rowAfterPaidUpgrade({ pendingTier: DIAMOND, pendingUpgradePaymentId: SECOND_UPGRADE_ID }));

      await confirmUpgradeCharge(SECOND_UPGRADE_ID, DIAMOND);

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID, SECOND_UPGRADE_ID]),
      });
    });
  });

  describe('changes of the period that keep the memory', () => {
    it('should keep it when a later upgrade is claimed and its charge created', async () => {
      seedPlan(rowAfterPaidUpgrade());

      await changeTo(DIAMOND);

      expect(storedSubscription()).toMatchObject({
        tier: PLATINUM,
        pendingTier: DIAMOND,
        pendingUpgradePaymentId: UNPAID_UPGRADE_CHARGE_ID,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID]),
      });
    });

    it('should keep it when a downgrade is scheduled', async () => {
      seedPlan(rowAfterPaidUpgrade({ to: DIAMOND }));

      await changeTo(PLATINUM);

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        pendingTier: PLATINUM,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID]),
      });
    });

    it('should keep it when a scheduled downgrade is undone', async () => {
      seedPlan(rowAfterPaidUpgrade({ to: DIAMOND, pendingTier: PLATINUM }));

      await changeTo(DIAMOND);

      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        pendingTier: null,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID]),
      });
    });

    it('should keep it when a pending upgrade with an unpaid charge is undone', async () => {
      seedPlan(rowAfterPaidUpgrade({ pendingTier: DIAMOND, pendingUpgradePaymentId: UNPAID_UPGRADE_CHARGE_ID }));

      await changeTo(PLATINUM);

      expect(storedSubscription()).toMatchObject({
        tier: PLATINUM,
        pendingTier: null,
        pendingUpgradePaymentId: null,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID]),
      });
    });
  });

  describe.each(REVOKING_EVENTS)('%s of any charge the memory holds', (event) => {
    beforeEach(() => {
      vi.setSystemTime(REFUNDED_AT);
    });

    describe.each(BOTH_UPGRADE_CHARGES)('charge of %s', (_label, paymentId, paidTier) => {
      beforeEach(() => {
        seedTwiceUpgradedPlan();
      });

      it('should acknowledge the event', async () => {
        await expect(revokeUpgradeCharge(event, paymentId, paidTier)).resolves.toBe(true);
      });

      it('should put the plan back on the tier the period started on, at the stored price', async () => {
        await revokeUpgradeCharge(event, paymentId, paidTier);

        expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly });
      });

      it('should clear the whole memory', async () => {
        await revokeUpgradeCharge(event, paymentId, paidTier);

        expect(storedSubscription()).toMatchObject({ tier: PRO, ...NO_UPGRADE_TO_UNDO });
      });

      it('should reprice the Asaas subscription to that price and tier reference, pending charges included', async () => {
        await revokeUpgradeCharge(event, paymentId, paidTier);

        expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
        expect(lastSubscriptionUpdate()).toEqual([
          httpClient,
          ASAAS_CONFIG,
          ASAAS_SUBSCRIPTION_ID,
          { value: LIST_PRICES.PRO.monthly, externalReference: subscriptionReference(PRO, trainerId), updatePendingPayments: true },
        ]);
      });

      it('should neither go to FREE nor delete the Asaas subscription', async () => {
        await revokeUpgradeCharge(event, paymentId, paidTier);

        expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
        expect(storedSubscription().tier).not.toBe(FREE);
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });
    });

    it('should drop a scheduled downgrade', async () => {
      seedTwiceUpgradedPlan({ pendingTier: PLATINUM });

      await revokeUpgradeCharge(event, SECOND_UPGRADE_ID, DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null });
    });

    describe('while a later upgrade waits for its unpaid charge', () => {
      beforeEach(() => {
        seedPlan(rowAfterPaidUpgrade({ pendingTier: DIAMOND, pendingUpgradePaymentId: UNPAID_UPGRADE_CHARGE_ID }));
      });

      it('should drop the pending upgrade', async () => {
        await revokeUpgradeCharge(event, FIRST_UPGRADE_ID, PLATINUM);

        expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null, ...NO_UPGRADE_TO_UNDO });
      });

      it('should delete the unpaid upgrade charge at Asaas', async () => {
        await revokeUpgradeCharge(event, FIRST_UPGRADE_ID, PLATINUM);

        expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UNPAID_UPGRADE_CHARGE_ID);
      });
    });

    it('should keep only the students the cap of the starting tier allows', async () => {
      seedTwiceUpgradedPlan({ from: STARTER });
      seedActiveStudents(world, trainerId, STUDENTS_ON_DIAMOND);

      await revokeUpgradeCharge(event, SECOND_UPGRADE_ID, DIAMOND);

      expect(storedSubscription().tier).toBe(STARTER);
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentStudentIds(PLAN_LIMITS.STARTER.studentCap));
    });
  });

  describe('a second revoked charge of the same memory', () => {
    beforeEach(() => {
      vi.setSystemTime(REFUNDED_AT);
      seedTwiceUpgradedPlan();
    });

    it.each([
      ['the first charge, then the second', [FIRST_UPGRADE_ID, PLATINUM], [SECOND_UPGRADE_ID, DIAMOND]],
      ['the second charge, then the first', [SECOND_UPGRADE_ID, DIAMOND], [FIRST_UPGRADE_ID, PLATINUM]],
    ])('should change nothing after %s', async (_label, [firstId, firstTier], [secondId, secondTier]) => {
      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED, firstId, firstTier);
      const afterFirst = storedSubscription();

      await expect(revokeUpgradeCharge(PAYMENT_REFUNDED, secondId, secondTier)).resolves.toBe(true);

      expect(afterFirst).toMatchObject({ tier: PRO, ...NO_UPGRADE_TO_UNDO });
      expect(storedSubscription()).toEqual(afterFirst);
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
    });
  });

  describe('undoRefundedUpgrade called with a charge that is not the first of the memory', () => {
    it('should answer true and restore the tier the period started on', async () => {
      vi.setSystemTime(REFUNDED_AT);
      seedTwiceUpgradedPlan();

      await expect(undoRefundedUpgrade(world.prisma, { id: SECOND_UPGRADE_ID }, logger, { config: ASAAS_CONFIG, httpClient })).resolves.toBe(
        true,
      );

      expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly, ...NO_UPGRADE_TO_UNDO });
    });
  });

  describe('scenario A: upgrade paid, downgrade scheduled and undone, then the upgrade charge is charged back', () => {
    it('should end on PRO at the old PRO price with no pending change', async () => {
      seedPlan(paidPlanRow(PRO));
      asaasClient.createPayment.mockResolvedValueOnce({ id: FIRST_UPGRADE_ID, invoiceUrl: null });
      await changeTo(DIAMOND);
      await confirmUpgradeCharge(FIRST_UPGRADE_ID, DIAMOND);
      await changeTo(PLATINUM);
      await changeTo(DIAMOND);
      const beforeChargeback = storedSubscription();
      vi.setSystemTime(REFUNDED_AT);

      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED, FIRST_UPGRADE_ID, DIAMOND);

      expect(beforeChargeback).toMatchObject({ tier: DIAMOND, pendingTier: null });
      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        priceAmount: LIST_PRICES.PRO.monthly,
        pendingTier: null,
        pendingUpgradePaymentId: null,
        ...NO_UPGRADE_TO_UNDO,
      });
      expect(lastSubscriptionUpdate()[3]).toEqual({
        value: LIST_PRICES.PRO.monthly,
        externalReference: subscriptionReference(PRO, trainerId),
        updatePendingPayments: true,
      });
    });

    it('should also end on PRO with no pending change when the downgrade is still scheduled at the chargeback', async () => {
      seedPlan(paidPlanRow(PRO));
      asaasClient.createPayment.mockResolvedValueOnce({ id: FIRST_UPGRADE_ID, invoiceUrl: null });
      await changeTo(DIAMOND);
      await confirmUpgradeCharge(FIRST_UPGRADE_ID, DIAMOND);
      await changeTo(PLATINUM);
      vi.setSystemTime(REFUNDED_AT);

      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED, FIRST_UPGRADE_ID, DIAMOND);

      expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly, pendingTier: null, ...NO_UPGRADE_TO_UNDO });
      expect(lastSubscriptionUpdate()[3]).toMatchObject({ value: LIST_PRICES.PRO.monthly, externalReference: subscriptionReference(PRO, trainerId) });
    });
  });

  describe('scenarios B and C: two paid upgrades in the period, both charges revoked', () => {
    beforeEach(async () => {
      seedPlan(paidPlanRow(PRO));
      asaasClient.createPayment
        .mockResolvedValueOnce({ id: FIRST_UPGRADE_ID, invoiceUrl: null })
        .mockResolvedValueOnce({ id: SECOND_UPGRADE_ID, invoiceUrl: null });
      await changeTo(PLATINUM);
      await confirmUpgradeCharge(FIRST_UPGRADE_ID, PLATINUM);
      await changeTo(DIAMOND);
      await confirmUpgradeCharge(SECOND_UPGRADE_ID, DIAMOND);
      vi.setSystemTime(REFUNDED_AT);
      vi.clearAllMocks();
      asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    });

    it('should remember PRO, its price and both charges after the second upgrade (setup check)', () => {
      expect(storedSubscription()).toMatchObject({
        tier: DIAMOND,
        ...upgradeMemory(PRO, LIST_PRICES.PRO.monthly, [FIRST_UPGRADE_ID, SECOND_UPGRADE_ID]),
      });
    });

    it('B: chargeback of the first charge should bring PRO back at the PRO price, and the refund of the second change nothing', async () => {
      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED, FIRST_UPGRADE_ID, PLATINUM);
      const afterChargeback = storedSubscription();

      await revokeUpgradeCharge(PAYMENT_REFUNDED, SECOND_UPGRADE_ID, DIAMOND);

      expect(afterChargeback).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly, ...NO_UPGRADE_TO_UNDO });
      expect(storedSubscription()).toEqual(afterChargeback);
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
    });

    it('C: refund of the second charge should bring PRO back as well, and the chargeback of the first change nothing', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED, SECOND_UPGRADE_ID, DIAMOND);
      const afterRefund = storedSubscription();

      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED, FIRST_UPGRADE_ID, PLATINUM);

      expect(afterRefund).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly, ...NO_UPGRADE_TO_UNDO });
      expect(storedSubscription()).toEqual(afterRefund);
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
    });
  });

  describe('scenario D: yearly founder price restored exactly from the stored price', () => {
    beforeEach(async () => {
      seedPlan(paidPlanRow(PRO, { billingCycle: YEARLY, founderPricing: true, priceAmount: FOUNDER_PRICES.PRO.yearly }));
      asaasClient.createPayment.mockResolvedValueOnce({ id: FIRST_UPGRADE_ID, invoiceUrl: null });
      await changeTo(PLATINUM);
      await confirmUpgradeCharge(FIRST_UPGRADE_ID, PLATINUM);
      enableBilling({ founderDiscountPercent: CHANGED_FOUNDER_DISCOUNT_PERCENT });
      vi.setSystemTime(REFUNDED_AT);
      vi.clearAllMocks();
      asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    });

    it('should remember the founder yearly PRO price (setup check: the discount really changed)', () => {
      expect(CHANGED_FOUNDER_DISCOUNT_PERCENT).not.toBe(FOUNDER_DISCOUNT_PERCENT);
      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, ...upgradeMemory(PRO, FOUNDER_PRICES.PRO.yearly, [FIRST_UPGRADE_ID]) });
    });

    it.each(REVOKING_EVENTS)('should store the remembered founder yearly price again after %s', async (event) => {
      await revokeUpgradeCharge(event, FIRST_UPGRADE_ID, PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, billingCycle: YEARLY, priceAmount: FOUNDER_PRICES.PRO.yearly });
    });

    it('should bill the remembered price at Asaas', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED, FIRST_UPGRADE_ID, PLATINUM);

      expect(lastSubscriptionUpdate()[3]).toEqual({
        value: FOUNDER_PRICES.PRO.yearly,
        externalReference: subscriptionReference(PRO, trainerId),
        updatePendingPayments: true,
      });
    });
  });

  describe('grandfathered price below today\'s list price', () => {
    it('should restore the grandfathered price, not the price the checkout would charge today', async () => {
      seedPlan(rowAfterPaidUpgrade({ upgradedFromPrice: GRANDFATHERED_PRO_PRICE }));
      vi.setSystemTime(REFUNDED_AT);

      await revokeUpgradeCharge(PAYMENT_REFUNDED, FIRST_UPGRADE_ID, PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: GRANDFATHERED_PRO_PRICE });
      expect(lastSubscriptionUpdate()[3]).toMatchObject({ value: GRANDFATHERED_PRO_PRICE });
    });
  });
});
