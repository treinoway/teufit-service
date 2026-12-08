import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { changeTier } from '../../src/services/asaas-subscription-service.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';
import { CHECKOUT_CONFLICT } from '../helpers/platform-billing-review4-world.js';
import {
  ASAAS_CONFIG,
  LIST_PRICES,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const HALFWAY = new Date('2027-04-16T12:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review4_keep_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review4_keep_1';
const UPGRADE_CHARGE_ID = 'pay_review4_keep_upgrade';
const OTHER_CHARGE_ID = 'pay_review4_keep_other';
const NO_CHARGE = null;

const PENDING_CHANGES_UNDONE = [
  { label: 'a pending upgrade with its charge', pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID },
  { label: 'a scheduled downgrade', pendingTier: STARTER, pendingUpgradePaymentId: NO_CHARGE },
];

const CHANGES_BEFORE_THE_UNDO_IS_WRITTEN = [
  {
    label: 'the upgrade charge is paid and the tier flips',
    pending: { pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID },
    concurrentData: { tier: PLATINUM, pendingTier: null, pendingUpgradePaymentId: null, priceAmount: LIST_PRICES.PLATINUM.monthly },
    asaasTierAfter: PLATINUM,
  },
  {
    label: 'another request replaces the upgrade with one to another tier',
    pending: { pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID },
    concurrentData: { pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_CHARGE_ID },
    asaasTierAfter: DIAMOND,
  },
  {
    label: 'a renewal applies the scheduled downgrade',
    pending: { pendingTier: STARTER, pendingUpgradePaymentId: NO_CHARGE },
    concurrentData: { tier: STARTER, pendingTier: null, pendingUpgradePaymentId: null, priceAmount: LIST_PRICES.STARTER.monthly },
    asaasTierAfter: STARTER,
  },
];

describe('platform-checkout-service: keeping the current plan undoes a pending change through a conditional write (review round 4)', () => {
  let world;
  let trainerId;
  let httpClient;
  let asaasBilling;

  const billingOf = (tier) => ({ value: LIST_PRICES[tier].monthly, externalReference: `tier:${tier}:trainer:${trainerId}` });

  const seedPlanWithPendingChange = (pending) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        ...pending,
      },
    }));
    asaasBilling = billingOf(pending.pendingTier);
  };

  const keepCurrentPlanWith = (prisma) => changeTier(prisma, ASAAS_CONFIG, httpClient, trainerId, PRO);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HALFWAY);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling();
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.updateSubscription.mockImplementation(async (_httpClient, _config, asaasSubscriptionId, changes) => {
      asaasBilling = { value: changes.value, externalReference: changes.externalReference };
      return { id: asaasSubscriptionId };
    });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(CHANGES_BEFORE_THE_UNDO_IS_WRITTEN)(
    'undo whose row changes between the read and the write: $label',
    ({ pending, concurrentData, asaasTierAfter }) => {
      let prisma;

      beforeEach(() => {
        seedPlanWithPendingChange(pending);
        prisma = prismaWithWriteAfterFirstRead(world, async () => {
          await writeSubscription(world, trainerId, concurrentData);
          asaasBilling = billingOf(asaasTierAfter);
        });
      });

      it('should answer 409 PLATFORM_PLAN_CHECKOUT_CONFLICT with resource.conflict', async () => {
        await expect(keepCurrentPlanWith(prisma)).rejects.toMatchObject(CHECKOUT_CONFLICT);
      });

      it('should leave the row as the other writer left it', async () => {
        await keepCurrentPlanWith(prisma).catch(() => {});

        expect(storedSubscription()).toMatchObject({ tier: PRO, ...concurrentData });
      });

      it('should leave the Asaas subscription billing what the other writer set, not the old tier', async () => {
        await keepCurrentPlanWith(prisma).catch(() => {});

        expect(asaasBilling).toEqual(billingOf(asaasTierAfter));
      });
    },
  );

  describe.each(PENDING_CHANGES_UNDONE)('undo of $label that nobody races (regression guard)', (pending) => {
    beforeEach(() => {
      seedPlanWithPendingChange(pending);
    });

    it('should answer the current tier with nothing pending', async () => {
      await expect(keepCurrentPlanWith(world.prisma)).resolves.toEqual({ tier: PRO, pendingTier: null });
    });

    it('should leave no pending change on the row', async () => {
      await keepCurrentPlanWith(world.prisma);

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        pendingTier: null,
        pendingUpgradePaymentId: null,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        priceAmount: LIST_PRICES.PRO.monthly,
      });
    });

    it('should put the Asaas subscription back on the price and reference of the current tier', async () => {
      await keepCurrentPlanWith(world.prisma);

      expect(asaasBilling).toEqual(billingOf(PRO));
      expect(asaasClient.updateSubscription).toHaveBeenLastCalledWith(
        httpClient,
        ASAAS_CONFIG,
        ASAAS_SUBSCRIPTION_ID,
        expect.objectContaining(billingOf(PRO)),
      );
    });
  });

  describe('undo of a pending upgrade that nobody races (regression guard)', () => {
    it('should delete the unpaid upgrade charge at Asaas', async () => {
      seedPlanWithPendingChange({ pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID });

      await keepCurrentPlanWith(world.prisma);

      expect(asaasClient.deletePayment).toHaveBeenCalledTimes(1);
      expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, UPGRADE_CHARGE_ID);
    });
  });
});
