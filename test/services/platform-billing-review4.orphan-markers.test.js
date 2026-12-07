import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import { orphanPaymentEntries } from '../helpers/platform-billing-review4-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PAYMENT_CONFIRMED, PAYMENT_RECEIVED } = ASAAS_WEBHOOK_EVENTS;
const CONFIRMING_EVENTS = [PAYMENT_CONFIRMED, PAYMENT_RECEIVED];
const NOW = new Date('2027-04-20T15:00:00.000Z');
const DUE_DATE = '2027-04-20';
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const ASAAS_CUSTOMER_ID = 'cus_review4_orphan_1';
const OTHER_CUSTOMER_ID = 'cus_review4_orphan_other';
const ASAAS_SUBSCRIPTION_ID = 'sub_review4_orphan_1';
const NEWER_SUBSCRIPTION_ID = 'sub_review4_orphan_newer';
const RENEWAL_PAYMENT_ID = 'pay_review4_orphan_renewal';
const UPGRADE_CHARGE_ID = 'pay_review4_orphan_upgrade';
const OTHER_UPGRADE_CHARGE_ID = 'pay_review4_orphan_other_upgrade';
const UNKNOWN_TRAINER_ID = 'trainer-review4-unknown';
const UPGRADE_CHARGE_VALUE = 25;

const UPGRADE_NO_LONGER_PENDING = [
  {
    label: 'the change was cancelled',
    rowChange: { pendingTier: null, pendingUpgradePaymentId: null },
  },
  {
    label: 'another change replaced it with its own charge',
    rowChange: { pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_UPGRADE_CHARGE_ID },
  },
];

describe('asaas-webhook-service: alert marker on every payment that needs a manual refund (review round 4)', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const seedPaidPlan = (overrides = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        pendingUpgradePaymentId: null,
        ...overrides,
      },
    }));
  };

  const seedPlanWithPendingUpgrade = () => seedPaidPlan({ pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID });

  const deliverWith = (prisma, event, payment) =>
    handleWebhookEvent(prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const renewalCharge = () => ({
    id: RENEWAL_PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    customer: ASAAS_CUSTOMER_ID,
    value: LIST_PRICES.PRO.monthly,
    dueDate: DUE_DATE,
    billingType: ASAAS_BILLING_TYPES.PIX,
    externalReference: `tier:${PRO}:trainer:${trainerId}`,
  });

  const upgradeCharge = (overrides = {}) => ({
    id: UPGRADE_CHARGE_ID,
    customer: ASAAS_CUSTOMER_ID,
    value: UPGRADE_CHARGE_VALUE,
    dueDate: DUE_DATE,
    billingType: ASAAS_BILLING_TYPES.PIX,
    externalReference: `upgrade:${PLATINUM}:trainer:${trainerId}`,
    ...overrides,
  });

  const prismaLosingTheRaceTo = (concurrentData) =>
    prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, concurrentData));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(CONFIRMING_EVENTS)('%s whose row moved to another Asaas subscription between the read and the write', (event) => {
    let prisma;

    beforeEach(() => {
      seedPaidPlan();
      prisma = prismaLosingTheRaceTo({ asaasSubscriptionId: NEWER_SUBSCRIPTION_ID, checkoutPendingSince: NOW });
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliverWith(prisma, event, renewalCharge());

      expect(orphanPaymentEntries(logger)).toHaveLength(1);
    });

    it('should name the payment in that entry', async () => {
      await deliverWith(prisma, event, renewalCharge());

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(Object.values(entry)).toContain(RENEWAL_PAYMENT_ID);
    });

    it('should name the trainer who paid in that entry', async () => {
      await deliverWith(prisma, event, renewalCharge());

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(entry.trainerId).toBe(trainerId);
    });

    it('should grant nothing on the row the other writer left (regression guard)', async () => {
      await deliverWith(prisma, event, renewalCharge());

      expect(storedSubscription()).toMatchObject({ asaasSubscriptionId: NEWER_SUBSCRIPTION_ID, checkoutPendingSince: NOW, currentPeriodEnd: PERIOD_END });
    });
  });

  describe.each(UPGRADE_NO_LONGER_PENDING)('upgrade charge confirmed after $label', ({ rowChange }) => {
    beforeEach(async () => {
      seedPlanWithPendingUpgrade();
      await writeSubscription(world, trainerId, rowChange);
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge());

      expect(orphanPaymentEntries(logger)).toHaveLength(1);
    });

    it('should name the payment in that entry', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge());

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(Object.values(entry)).toContain(UPGRADE_CHARGE_ID);
    });

    it('should keep the tier and what is pending (regression guard)', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge());

      expect(storedSubscription()).toMatchObject({ tier: PRO, ...rowChange });
    });
  });

  describe('upgrade charge confirmed while the change is cancelled between the read and the write', () => {
    let prisma;

    beforeEach(() => {
      seedPlanWithPendingUpgrade();
      prisma = prismaLosingTheRaceTo({ pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliverWith(prisma, PAYMENT_CONFIRMED, upgradeCharge());

      expect(orphanPaymentEntries(logger)).toHaveLength(1);
    });

    it('should name the payment in that entry', async () => {
      await deliverWith(prisma, PAYMENT_CONFIRMED, upgradeCharge());

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(Object.values(entry)).toContain(UPGRADE_CHARGE_ID);
    });

    it('should keep the tier (regression guard)', async () => {
      await deliverWith(prisma, PAYMENT_CONFIRMED, upgradeCharge());

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null });
    });
  });

  describe('upgrade charge confirmed for a trainer who has no subscription row', () => {
    const chargeOfUnknownTrainer = () => upgradeCharge({ externalReference: `upgrade:${PLATINUM}:trainer:${UNKNOWN_TRAINER_ID}` });

    beforeEach(() => {
      seedPlanWithPendingUpgrade();
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, chargeOfUnknownTrainer());

      expect(orphanPaymentEntries(logger)).toHaveLength(1);
    });

    it('should name the payment in that entry', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, chargeOfUnknownTrainer());

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(Object.values(entry)).toContain(UPGRADE_CHARGE_ID);
    });

    it('should still acknowledge the event and record nothing (regression guard)', async () => {
      await expect(deliverWith(world.prisma, PAYMENT_CONFIRMED, chargeOfUnknownTrainer())).resolves.toBe(true);

      expect(world.rows('platformSubscriptionPayment')).toHaveLength(0);
    });
  });

  describe('upgrade charge confirmed for a row that belongs to another Asaas customer', () => {
    beforeEach(() => {
      seedPlanWithPendingUpgrade();
    });

    it('should log one error entry with the orphan-payment marker', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge({ customer: OTHER_CUSTOMER_ID }));

      expect(orphanPaymentEntries(logger)).toHaveLength(1);
    });

    it('should name the payment in that entry', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge({ customer: OTHER_CUSTOMER_ID }));

      const [entry = {}] = orphanPaymentEntries(logger);
      expect(Object.values(entry)).toContain(UPGRADE_CHARGE_ID);
    });

    it('should not upgrade the row (regression guard)', async () => {
      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge({ customer: OTHER_CUSTOMER_ID }));

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID });
    });
  });

  describe('payments that are applied (regression guards)', () => {
    it('should log no orphan-payment entry for an upgrade charge that flips the tier', async () => {
      seedPlanWithPendingUpgrade();

      await deliverWith(world.prisma, PAYMENT_CONFIRMED, upgradeCharge());

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null });
      expect(orphanPaymentEntries(logger)).toHaveLength(0);
    });

    it('should log no orphan-payment entry for a renewal of the subscription the row holds', async () => {
      seedPaidPlan();

      await deliverWith(world.prisma, PAYMENT_CONFIRMED, renewalCharge());

      expect(world.row('platformSubscriptionPayment', { asaasPaymentId: RENEWAL_PAYMENT_ID })).toMatchObject({
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      });
      expect(orphanPaymentEntries(logger)).toHaveLength(0);
    });
  });
});
