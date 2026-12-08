import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { MOVED_TO_FREE, prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import {
  ASAAS_CONFIG,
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
  PERIOD_END,
  PERIOD_PAYMENT_ID,
  PERIOD_START,
  REFUNDED_AT,
  RENEWAL_DAY,
  UPGRADED_AT,
  UPGRADE_PAYMENT_ID,
  mostRecentStudentIds,
  rowAfterPaidUpgrade,
  rowAwaitingUpgradeCharge,
  seedActiveStudents,
  seedPeriodAndUpgradeCharges,
  subscriptionReference,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { PAYMENT_CONFIRMED, PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];
const STUDENTS_ON_PLATINUM = 45;
const PRO_STUDENT_CAP = PLAN_LIMITS.PRO.studentCap;
const STARTER_STUDENT_CAP = PLAN_LIMITS.STARTER.studentCap;
const NEXT_PERIOD_START = new Date(`${RENEWAL_DAY}T00:00:00.000Z`);
const NEXT_PERIOD_END = new Date('2027-03-01T00:00:00.000Z');

const PREVIOUS_TIER_PRICES = [
  ['PRO monthly at list price', { from: PRO, to: PLATINUM, billingCycle: MONTHLY, founderPricing: false }, LIST_PRICES.PRO.monthly],
  ['PRO yearly at list price', { from: PRO, to: PLATINUM, billingCycle: YEARLY, founderPricing: false }, LIST_PRICES.PRO.yearly],
  ['PRO monthly at the founder price', { from: PRO, to: PLATINUM, billingCycle: MONTHLY, founderPricing: true }, FOUNDER_PRICES.PRO.monthly],
  ['PLATINUM yearly at the founder price', { from: PLATINUM, to: DIAMOND, billingCycle: YEARLY, founderPricing: true }, FOUNDER_PRICES.PLATINUM.yearly],
  ['STARTER monthly, which has no founder price', { from: STARTER, to: PRO, billingCycle: MONTHLY, founderPricing: true }, LIST_PRICES.STARTER.monthly],
];

const CHANGES_MADE_MEANWHILE = [
  ['the billing job moved the plan to FREE', { ...MOVED_TO_FREE, ...NO_UPGRADE_TO_UNDO }],
  ['an admin granted another tier', { tier: DIAMOND, ...NO_UPGRADE_TO_UNDO }],
  [
    'a renewal started a new period at the upgraded price',
    { currentPeriodStart: NEXT_PERIOD_START, currentPeriodEnd: NEXT_PERIOD_END, ...NO_UPGRADE_TO_UNDO },
  ],
];

describe('asaas-webhook-service: refund or chargeback of a paid upgrade charge puts the plan back on its previous tier', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const seedUpgradedPlan = (overrides = {}) => {
    ({ trainerId } = seedTrainer(world, { subscription: rowAfterPaidUpgrade(overrides) }));
    seedPeriodAndUpgradeCharges(world, trainerId);
  };

  const deliverWith = (prisma, event, payment) => handleWebhookEvent(prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const revokeUpgradeCharge = (event, payment = {}) =>
    deliverWith(world.prisma, event, upgradeChargeOf(trainerId, { status: REFUNDED, ...payment }));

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

  describe.each(REVOKING_EVENTS)('%s of the charge that paid for the upgrade', (event) => {
    beforeEach(() => {
      seedUpgradedPlan();
      seedActiveStudents(world, trainerId, STUDENTS_ON_PLATINUM);
    });

    it('should acknowledge the event', async () => {
      await expect(revokeUpgradeCharge(event)).resolves.toBe(true);
    });

    it('should put the plan back on the tier it had before the upgrade', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription().tier).toBe(PRO);
    });

    it('should forget the upgrade, so it cannot be undone twice', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription()).toMatchObject({ tier: PRO, ...NO_UPGRADE_TO_UNDO });
    });

    it('should store the price of the previous tier again', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription()).toMatchObject({ tier: PRO, priceAmount: LIST_PRICES.PRO.monthly });
    });

    it('should not send the plan to FREE: status, Asaas link, cycle and pending change stay', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        status: ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        cancelAtPeriodEnd: false,
        pendingTier: null,
        pendingUpgradePaymentId: null,
      });
    });

    it('should leave the period dates unchanged', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription()).toMatchObject({ tier: PRO, currentPeriodStart: PERIOD_START, currentPeriodEnd: PERIOD_END });
    });

    it('should reprice the Asaas subscription to the previous tier and its reference', async () => {
      await revokeUpgradeCharge(event);

      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
      expect(asaasClient.updateSubscription).toHaveBeenCalledWith(
        httpClient,
        ASAAS_CONFIG,
        ASAAS_SUBSCRIPTION_ID,
        expect.objectContaining({ value: LIST_PRICES.PRO.monthly, externalReference: subscriptionReference(PRO, trainerId) }),
      );
    });

    it('should not delete the Asaas subscription', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription().tier).toBe(PRO);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should pause the students beyond the cap of the previous tier, keeping the most recently active', async () => {
      await revokeUpgradeCharge(event);

      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentStudentIds(PRO_STUDENT_CAP));
    });

    it('should leave the payment of the running period CONFIRMED', async () => {
      await revokeUpgradeCharge(event);

      expect(storedSubscription().tier).toBe(PRO);
      expect(storedPayment(PERIOD_PAYMENT_ID)).toMatchObject({ status: CONFIRMED });
    });

    it('should change nothing when the same event is delivered again', async () => {
      await revokeUpgradeCharge(event);
      const afterFirstDelivery = storedSubscription();

      await expect(revokeUpgradeCharge(event)).resolves.toBe(true);

      expect(afterFirstDelivery.tier).toBe(PRO);
      expect(storedSubscription()).toEqual(afterFirstDelivery);
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentStudentIds(PRO_STUDENT_CAP));
    });
  });

  describe('PAYMENT_REFUNDED of the charge that paid for the upgrade', () => {
    beforeEach(() => {
      seedUpgradedPlan();
    });

    it('should mark the stored upgrade charge REFUNDED, as today', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED);

      expect(storedPayment(UPGRADE_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
    });

    it('should keep the plan on the previous tier when a chargeback of the same charge follows', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED);
      const afterRefund = storedSubscription();

      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED);

      expect(afterRefund.tier).toBe(PRO);
      expect(storedSubscription()).toEqual(afterRefund);
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
    });
  });

  describe('PAYMENT_CHARGEBACK_REQUESTED followed by PAYMENT_REFUNDED of the same upgrade charge', () => {
    it('should undo the upgrade once and then only mark the payment REFUNDED', async () => {
      seedUpgradedPlan();
      await revokeUpgradeCharge(PAYMENT_CHARGEBACK_REQUESTED);
      const afterChargeback = storedSubscription();

      await revokeUpgradeCharge(PAYMENT_REFUNDED);

      expect(afterChargeback.tier).toBe(PRO);
      expect(storedSubscription()).toEqual(afterChargeback);
      expect(storedPayment(UPGRADE_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
    });
  });

  describe.each(PREVIOUS_TIER_PRICES)('previous plan was %s', (_label, plan, previousPrice) => {
    beforeEach(() => {
      seedUpgradedPlan(plan);
    });

    it('should store the price the checkout charges for that tier, cycle and founder state', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED, { tier: plan.to });

      expect(storedSubscription()).toMatchObject({ tier: plan.from, priceAmount: previousPrice, billingCycle: plan.billingCycle });
    });

    it('should bill the next renewals at that price at Asaas', async () => {
      await revokeUpgradeCharge(PAYMENT_REFUNDED, { tier: plan.to });

      expect(asaasClient.updateSubscription).toHaveBeenCalledWith(
        httpClient,
        ASAAS_CONFIG,
        ASAAS_SUBSCRIPTION_ID,
        expect.objectContaining({ value: previousPrice, externalReference: subscriptionReference(plan.from, trainerId) }),
      );
    });
  });

  describe('previous tier with a lower student cap than the students in use', () => {
    it('should keep only the students the STARTER cap allows after an upgrade to PRO is refunded', async () => {
      seedUpgradedPlan({ from: STARTER, to: PRO });
      seedActiveStudents(world, trainerId, PRO_STUDENT_CAP);

      await revokeUpgradeCharge(PAYMENT_REFUNDED, { tier: PRO });

      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentStudentIds(STARTER_STUDENT_CAP));
    });

    it('should pause no student when they all fit the previous tier', async () => {
      seedUpgradedPlan();
      seedActiveStudents(world, trainerId, PRO_STUDENT_CAP);

      await revokeUpgradeCharge(PAYMENT_REFUNDED);

      expect(storedSubscription().tier).toBe(PRO);
      expect(activeStudentIds(world, trainerId)).toHaveLength(PRO_STUDENT_CAP);
    });
  });

  describe('upgrade paid and then refunded, from the webhook alone', () => {
    it('should end on the tier the plan had before the upgrade charge was confirmed', async () => {
      ({ trainerId } = seedTrainer(world, { subscription: rowAwaitingUpgradeCharge() }));
      vi.setSystemTime(UPGRADED_AT);
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeChargeOf(trainerId));
      const upgraded = storedSubscription();
      vi.setSystemTime(REFUNDED_AT);

      await revokeUpgradeCharge(PAYMENT_REFUNDED);

      expect(upgraded.tier).toBe(PLATINUM);
      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        priceAmount: LIST_PRICES.PRO.monthly,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        ...NO_UPGRADE_TO_UNDO,
      });
    });
  });

  describe.each(REVOKING_EVENTS)('%s while the row changes between the read and the write', (event) => {
    describe.each(CHANGES_MADE_MEANWHILE)('%s', (_label, concurrentData) => {
      let racingPrisma;
      let rowAfterConcurrentWrite;

      beforeEach(() => {
        seedUpgradedPlan();
        seedActiveStudents(world, trainerId, STUDENTS_ON_PLATINUM);
        racingPrisma = prismaWithWriteAfterFirstRead(world, async () => {
          await writeSubscription(world, trainerId, concurrentData);
          rowAfterConcurrentWrite = storedSubscription();
        });
      });

      it('should leave the row as the other writer left it', async () => {
        await expect(deliverWith(racingPrisma, event, upgradeChargeOf(trainerId, { status: REFUNDED }))).resolves.toBe(true);

        expect(rowAfterConcurrentWrite).toBeDefined();
        expect(storedSubscription()).toEqual(rowAfterConcurrentWrite);
      });

      it('should not reprice the Asaas subscription', async () => {
        await deliverWith(racingPrisma, event, upgradeChargeOf(trainerId, { status: REFUNDED }));

        expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      });

      it('should pause no student for the previous tier', async () => {
        await deliverWith(racingPrisma, event, upgradeChargeOf(trainerId, { status: REFUNDED }));

        expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_ON_PLATINUM);
      });
    });
  });

  describe('tier the undo lands on', () => {
    it.each(REVOKING_EVENTS)('should be neither FREE nor the upgraded tier after %s', async (event) => {
      seedUpgradedPlan();

      await revokeUpgradeCharge(event);

      expect(storedSubscription().tier).not.toBe(FREE);
      expect(storedSubscription().tier).not.toBe(PLATINUM);
    });
  });
});
