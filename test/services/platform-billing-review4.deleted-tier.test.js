import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_CYCLES,
  ASAAS_UNLINK_DATA,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import { createSpyPrisma, prismaRecordingSubscriptionWrites } from '../helpers/platform-billing-review4-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-06T15:00:00.000Z');
const PERIOD_START = new Date('2026-12-06T00:00:00.000Z');
const PERIOD_END = new Date('2027-01-06T00:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review4_deleted_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review4_deleted_1';
const PAID_PRICE = FOUNDER_PRICES.PRO.monthly;

const ROWS_THAT_BECOME_PRO_MEANWHILE = [
  {
    label: 'a BETA row that paid early, whose plan the job starts',
    tier: BETA,
    seeded: { checkoutPendingSince: null, pendingTier: PRO, currentPeriodStart: PERIOD_START, currentPeriodEnd: PERIOD_END },
    becomesPro: { tier: PRO, pendingTier: null, pendingUpgradePaymentId: null },
  },
  {
    label: 'a FREE row with an open checkout, whose first charge is confirmed',
    tier: FREE,
    seeded: { checkoutPendingSince: new Date(NOW.getTime() - DAY_MS) },
    becomesPro: { tier: PRO, status: ACTIVE, checkoutPendingSince: null, currentPeriodStart: PERIOD_START, currentPeriodEnd: PERIOD_END },
  },
];

describe('asaas-webhook-service: SUBSCRIPTION_DELETED unlink is conditional on the tier that was read (review round 4)', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const seedLinkedRow = (tier, overrides = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: PAID_PRICE,
        pendingUpgradePaymentId: null,
        ...overrides,
      },
    }));
  };

  const deliverWith = (prisma) =>
    handleWebhookEvent(
      prisma,
      { event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_DELETED, subscription: { id: ASAAS_SUBSCRIPTION_ID } },
      logger,
      { config: ASAAS_CONFIG, httpClient },
    );

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    logger = createLogger();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_THAT_BECOME_PRO_MEANWHILE)('$label', ({ tier, seeded, becomesPro }) => {
    beforeEach(() => {
      seedLinkedRow(tier, seeded);
    });

    it('should write the unlink only while the row still has the tier and the Asaas subscription that were read', async () => {
      const { prisma, conditionalWrites } = prismaRecordingSubscriptionWrites(world);

      await deliverWith(prisma);

      expect(conditionalWrites).toHaveLength(1);
      expect(conditionalWrites[0].where).toMatchObject({
        id: storedSubscription().id,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        tier,
      });
    });

    it('should keep the Asaas link of the row when it became PRO between the read and the write', async () => {
      const prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, becomesPro));

      await deliverWith(prisma);

      expect(storedSubscription()).toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should keep the billing cycle and the price of that PRO row', async () => {
      const prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, becomesPro));

      await deliverWith(prisma);

      expect(storedSubscription()).toMatchObject({ tier: PRO, billingCycle: MONTHLY, priceAmount: PAID_PRICE });
    });

    it('should still acknowledge the event when the write matches nothing', async () => {
      const prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, becomesPro));

      await expect(deliverWith(prisma)).resolves.toBe(true);
    });

    it('should still keep the tier and drop the link and the billing terms when nothing races (regression guard)', async () => {
      await deliverWith(world.prisma);

      expect(storedSubscription()).toMatchObject({
        tier,
        status: ACTIVE,
        asaasSubscriptionId: null,
        checkoutPendingSince: null,
        billingCycle: null,
        priceAmount: null,
        pendingTier: null,
      });
    });
  });

  describe('with platform billing off', () => {
    const SUBSCRIPTION_ROW_ID = 'platsub-review4-off';
    let prisma;

    beforeEach(() => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      prisma = createSpyPrisma({
        subscription: { id: SUBSCRIPTION_ROW_ID, trainerId: 'trainer-a', tier: BETA, status: ACTIVE, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID },
      });
    });

    it('should unlink through one unconditional update of the row id, as today', async () => {
      await deliverWith(prisma);

      expect(prisma.platformSubscription.update).toHaveBeenCalledTimes(1);
      expect(prisma.platformSubscription.update).toHaveBeenCalledWith({ where: { id: SUBSCRIPTION_ROW_ID }, data: ASAAS_UNLINK_DATA });
    });

    it('should issue no conditional write', async () => {
      await deliverWith(prisma);

      expect(prisma.platformSubscription.updateMany).not.toHaveBeenCalled();
    });
  });
});
