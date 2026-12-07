import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-guarantee-world.js')).createGuaranteeAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import * as refundService from '../../src/services/platform-refund-service.js';
import { AppError } from '../../src/errors/app-error.js';
import {
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import { CHECKOUT_CONFLICT } from '../helpers/platform-billing-review4-world.js';
import { MOVED_TO_FREE } from '../helpers/platform-billing-review3-world.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  FIRST_PAYMENT_ID,
  INSIDE_GUARANTEE,
  PAID_DAY,
  PERIOD_START,
  REFUND_FAILED,
  paidPlanRow,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';
import {
  ASAAS_SUBSCRIPTION_ID as UPGRADED_ASAAS_SUBSCRIPTION_ID,
  NO_UPGRADE_TO_UNDO,
  REFUNDED_AT,
  UPGRADE_PAYMENT_ID,
  rowAfterPaidUpgrade,
  seedPeriodAndUpgradeCharges,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { FREE, BETA, PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const OTHER_ASAAS_SUBSCRIPTION_ID = 'sub_refund_service_other';
const UNKNOWN_ASAAS_SUBSCRIPTION_ID = 'sub_refund_service_unknown';
const PAID_STUDENT_COUNT = 5;
const DAY_BEFORE_THE_PERIOD = new Date(PERIOD_START.getTime() - DAY_MS);
const MALFORMED_DUE_DATE = 'not-a-date';

// Builds the error the Asaas client throws when Asaas answers 400.
function asaasRefused() {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: 'Asaas API returned 400',
    details: { asaasStatus: 400 },
  });
}

describe('platform-refund-service', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = FIRST_PAYMENT_ID) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const asaas = () => ({ config: ASAAS_CONFIG, httpClient });

  const loggedEvents = (level) => logger[level].mock.calls.map(([context]) => context?.event).filter(Boolean);

  const seedPaidTrainer = (subscription = paidPlanRow()) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
    seedPayment(world, storedSubscription().id);
    seedStudentsByRecency(world, trainerId, PAID_STUDENT_COUNT, INSIDE_GUARANTEE);
  };

  const seedEarlyPaidFounder = () => {
    ({ trainerId } = seedTrainer(world, { subscription: betaRowPaidEarly() }));
    seedPayment(world, storedSubscription().id, {
      asaasPaymentId: EARLY_PAYMENT_ID,
      amount: FOUNDER_PRO_MONTHLY,
      dueDate: PAID_PERIOD_START,
      paidAt: PAID_EARLY_AT,
    });
    seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT, INSIDE_GUARANTEE);
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: REFUNDED });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.updateSubscription.mockResolvedValue({ id: UPGRADED_ASAAS_SUBSCRIPTION_ID });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('NO_BILLING_TERMS', () => {
    it('should clear the cycle, the price, the pending change and the upgrade to undo', () => {
      expect(refundService.NO_BILLING_TERMS).toEqual({
        billingCycle: null,
        priceAmount: null,
        pendingTier: null,
        pendingUpgradePaymentId: null,
        ...NO_UPGRADE_TO_UNDO,
      });
    });

    it('should be frozen', () => {
      expect(Object.isFrozen(refundService.NO_BILLING_TERMS)).toBe(true);
    });
  });

  describe('utcDay', () => {
    it('should format an instant as its UTC day', () => {
      expect(refundService.utcDay(new Date('2026-12-05T23:30:00.000-03:00'))).toBe('2026-12-06');
    });
  });

  describe('parseDueDate', () => {
    it('should parse an Asaas due date', () => {
      expect(refundService.parseDueDate(PAID_DAY)).toEqual(new Date(`${PAID_DAY}T00:00:00.000Z`));
    });

    it('should answer now when the due date is missing', () => {
      expect(refundService.parseDueDate(undefined)).toEqual(INSIDE_GUARANTEE);
    });

    it('should answer now when the due date is malformed', () => {
      expect(refundService.parseDueDate(MALFORMED_DUE_DATE)).toEqual(INSIDE_GUARANTEE);
    });
  });

  describe('findSubscriptionByAsaasId', () => {
    it('should find the row that holds the Asaas subscription', async () => {
      seedPaidTrainer();

      await expect(refundService.findSubscriptionByAsaasId(world.prisma, ASAAS_SUBSCRIPTION_ID)).resolves.toMatchObject({ trainerId });
    });

    it('should answer null when no row holds it', async () => {
      seedPaidTrainer();

      await expect(refundService.findSubscriptionByAsaasId(world.prisma, UNKNOWN_ASAAS_SUBSCRIPTION_ID)).resolves.toBeNull();
    });

    it('should answer null without a query when no id is given', async () => {
      const prisma = { platformSubscription: { findFirst: vi.fn() } };

      await expect(refundService.findSubscriptionByAsaasId(prisma, null)).resolves.toBeNull();

      expect(prisma.platformSubscription.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('stillOnPaidSubscription', () => {
    it('should match the row by id and Asaas subscription with no checkout pending', () => {
      const row = { id: 'platsub-x', asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, tier: PRO };

      expect(refundService.stillOnPaidSubscription(row)).toEqual({
        id: 'platsub-x',
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        checkoutPendingSince: null,
      });
    });
  });

  describe('deleteAsaasSubscriptionQuietly', () => {
    it('should delete the subscription at Asaas', async () => {
      await refundService.deleteAsaasSubscriptionQuietly(asaas(), ASAAS_SUBSCRIPTION_ID, logger);

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    });

    it('should do nothing without an Asaas client', async () => {
      await refundService.deleteAsaasSubscriptionQuietly(null, ASAAS_SUBSCRIPTION_ID, logger);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should do nothing without an Asaas subscription id', async () => {
      await refundService.deleteAsaasSubscriptionQuietly(asaas(), null, logger);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should not throw and log subscription_not_deleted when Asaas fails', async () => {
      asaasClient.deleteSubscription.mockRejectedValue(asaasRefused());

      await expect(refundService.deleteAsaasSubscriptionQuietly(asaas(), ASAAS_SUBSCRIPTION_ID, logger)).resolves.toBeUndefined();

      expect(loggedEvents('error')).toEqual([PLATFORM_BILLING_LOG_EVENTS.SUBSCRIPTION_NOT_DELETED]);
    });
  });

  describe('revokeCurrentPeriod', () => {
    const revoke = (payment, paymentRow) => refundService.revokeCurrentPeriod(world.prisma, payment, paymentRow, logger, asaas());

    const paymentOfThePeriod = (overrides = {}) => ({ id: FIRST_PAYMENT_ID, subscription: ASAAS_SUBSCRIPTION_ID, dueDate: PAID_DAY, ...overrides });

    describe('a paid tier whose payment of the current period was revoked', () => {
      beforeEach(() => {
        seedPaidTrainer();
      });

      it('should answer true and move the plan to FREE', async () => {
        await expect(revoke(paymentOfThePeriod(), storedPayment())).resolves.toBe(true);

        expect(storedSubscription()).toMatchObject(MOVED_TO_FREE);
      });

      it('should delete the Asaas subscription', async () => {
        await revoke(paymentOfThePeriod(), storedPayment());

        expect(asaasClient.deleteSubscription).toHaveBeenCalledTimes(1);
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
      });

      it('should answer false and change nothing when the payment row was already REFUNDED', async () => {
        const before = storedSubscription();

        await expect(revoke(paymentOfThePeriod(), { ...storedPayment(), status: REFUNDED })).resolves.toBe(false);

        expect(storedSubscription()).toEqual(before);
        expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      });

      it('should answer false when the payment belongs to another Asaas subscription', async () => {
        const before = storedSubscription();

        await expect(revoke(paymentOfThePeriod({ subscription: OTHER_ASAAS_SUBSCRIPTION_ID }), null)).resolves.toBe(false);

        expect(storedSubscription()).toEqual(before);
      });

      it('should answer false when the payment paid a previous period', async () => {
        const before = storedSubscription();
        const previousPeriodRow = { ...storedPayment(), dueDate: DAY_BEFORE_THE_PERIOD };

        await expect(revoke(paymentOfThePeriod(), previousPeriodRow)).resolves.toBe(false);

        expect(storedSubscription()).toEqual(before);
      });
    });

    it('should answer false when no row holds the payment', async () => {
      await expect(revoke(paymentOfThePeriod({ subscription: UNKNOWN_ASAAS_SUBSCRIPTION_ID }), null)).resolves.toBe(false);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    describe('a BETA row whose early payment was revoked', () => {
      beforeEach(() => {
        vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
        seedEarlyPaidFounder();
      });

      it('should answer true, keep BETA and take the bought plan off', async () => {
        const payment = { id: EARLY_PAYMENT_ID, subscription: EARLY_ASAAS_SUBSCRIPTION_ID };

        await expect(revoke(payment, storedPayment(EARLY_PAYMENT_ID))).resolves.toBe(true);

        expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: null, asaasSubscriptionId: null });
        expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, EARLY_ASAAS_SUBSCRIPTION_ID);
        expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
      });
    });
  });

  describe('undoRefundedUpgrade', () => {
    const undo = (asaasClientArg = asaas()) =>
      refundService.undoRefundedUpgrade(world.prisma, { id: UPGRADE_PAYMENT_ID }, logger, asaasClientArg);

    beforeEach(() => {
      vi.setSystemTime(REFUNDED_AT);
    });

    describe('a plan that remembers this charge as its upgrade', () => {
      beforeEach(() => {
        ({ trainerId } = seedTrainer(world, { subscription: rowAfterPaidUpgrade() }));
        seedPeriodAndUpgradeCharges(world, trainerId);
      });

      it('should answer true and put the plan back on the previous tier at its price', async () => {
        await expect(undo()).resolves.toBe(true);

        expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly, ...NO_UPGRADE_TO_UNDO });
      });

      it('should reprice the Asaas subscription once', async () => {
        await undo();

        expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
        expect(asaasClient.updateSubscription.mock.calls[0][2]).toBe(UPGRADED_ASAAS_SUBSCRIPTION_ID);
      });

      it('should still answer true and log reprice_failed when no Asaas client is given', async () => {
        await expect(undo(null)).resolves.toBe(true);

        expect(storedSubscription().tier).toBe(PRO);
        expect(loggedEvents('error')).toEqual([PLATFORM_BILLING_LOG_EVENTS.REPRICE_FAILED]);
      });

      it('should still answer true and log reprice_failed when Asaas refuses the new price', async () => {
        asaasClient.updateSubscription.mockRejectedValue(asaasRefused());

        await expect(undo()).resolves.toBe(true);

        expect(storedSubscription().tier).toBe(PRO);
        expect(loggedEvents('error')).toEqual([PLATFORM_BILLING_LOG_EVENTS.REPRICE_FAILED]);
      });
    });

    it('should answer false when no plan remembers the charge', async () => {
      seedPaidTrainer(paidPlanRow({ tier: PLATINUM }));

      await expect(undo()).resolves.toBe(false);

      expect(storedSubscription().tier).toBe(PLATINUM);
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });

    it('should answer false when the tier it came from is not purchasable', async () => {
      ({ trainerId } = seedTrainer(world, { subscription: rowAfterPaidUpgrade({ from: FREE }) }));

      await expect(undo()).resolves.toBe(false);

      expect(storedSubscription().tier).toBe(PLATINUM);
      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
    });
  });

  describe('refundUnderGuarantee', () => {
    const refund = (subscription = storedSubscription(), paymentRow = storedPayment()) =>
      refundService.refundUnderGuarantee(world.prisma, asaas(), { subscription, paymentRow }, logger);

    beforeEach(() => {
      seedPaidTrainer();
    });

    it('should claim the payment, ask Asaas for the refund and move the plan to FREE', async () => {
      await expect(refund()).resolves.toBeUndefined();

      expect(asaasClient.refundPayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, FIRST_PAYMENT_ID);
      expect(storedPayment()).toMatchObject({ status: REFUNDED });
      expect(storedSubscription()).toMatchObject(MOVED_TO_FREE);
    });

    it('should throw 409 and not call Asaas when the payment is no longer CONFIRMED', async () => {
      const paymentRow = storedPayment();
      await world.prisma.platformSubscriptionPayment.updateMany({ where: { asaasPaymentId: FIRST_PAYMENT_ID }, data: { status: REFUNDED } });

      await expect(refund(storedSubscription(), paymentRow)).rejects.toMatchObject(CHECKOUT_CONFLICT);

      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
    });

    it('should throw 502 refundFailed and roll the row back to CONFIRMED when Asaas refuses and the payment is still paid', async () => {
      asaasClient.refundPayment.mockRejectedValue(asaasRefused());
      asaasClient.getPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID, status: CONFIRMED });

      await expect(refund()).rejects.toMatchObject(REFUND_FAILED);

      expect(storedPayment()).toMatchObject({ status: CONFIRMED });
      expect(storedSubscription().tier).toBe(PRO);
    });

    it('should not throw and log refund_not_revoked when the refund went through but no plan could be taken away', async () => {
      const staleSubscription = { ...storedSubscription(), asaasSubscriptionId: OTHER_ASAAS_SUBSCRIPTION_ID };

      await expect(refund(staleSubscription)).resolves.toBeUndefined();

      expect(storedPayment()).toMatchObject({ status: REFUNDED });
      expect(loggedEvents('error')).toContain(PLATFORM_BILLING_LOG_EVENTS.REFUND_NOT_REVOKED);
    });
  });
});
