import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { changeTier } from '../../src/services/asaas-subscription-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  CHANGE_NOT_ALLOWED,
  MOVED_TO_FREE,
  prismaWithWriteAfterFirstRead,
  writeSubscription,
} from '../helpers/platform-billing-review3-world.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const HALFWAY = new Date('2027-04-16T12:00:00.000Z');
const ONE_HOUR_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - HOUR_MS);
const ONE_DAY_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - DAY_MS);
const ASAAS_CUSTOMER_ID = 'cus_review3_change_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review3_change_1';
const NEW_CHARGE_ID = 'pay_review3_change_new';
const OTHER_CHARGE_ID = 'pay_review3_change_other';

const CHANGES_WHILE_THE_CHARGE_IS_CREATED = [
  {
    label: 'the pending upgrade is cancelled',
    concurrentData: { pendingTier: null, pendingUpgradePaymentId: null },
    rowAfter: { tier: PRO, pendingTier: null, pendingUpgradePaymentId: null },
  },
  {
    label: 'another upgrade takes the claim with its own charge',
    concurrentData: { pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_CHARGE_ID },
    rowAfter: { tier: PRO, pendingTier: DIAMOND, pendingUpgradePaymentId: OTHER_CHARGE_ID },
  },
  {
    label: 'the billing job moves the plan to FREE',
    concurrentData: MOVED_TO_FREE,
    rowAfter: { tier: FREE, asaasSubscriptionId: null, pendingTier: null, pendingUpgradePaymentId: null },
  },
];

const CHANGES_BEFORE_A_FREE_UPGRADE_IS_WRITTEN = [
  {
    label: 'the billing job moves the plan to FREE',
    concurrentData: MOVED_TO_FREE,
    rowAfter: { tier: FREE, asaasSubscriptionId: null, pendingTier: null, priceAmount: null },
  },
  {
    label: 'another request schedules a downgrade',
    concurrentData: { pendingTier: STARTER },
    rowAfter: { tier: PRO, pendingTier: STARTER },
  },
];

const CHANGES_BEFORE_A_DOWNGRADE_IS_WRITTEN = [
  {
    label: 'the billing job moves the plan to FREE',
    concurrentData: MOVED_TO_FREE,
    rowAfter: { tier: FREE, asaasSubscriptionId: null, pendingTier: null },
  },
  {
    label: 'another request claims an upgrade with its charge',
    concurrentData: { pendingTier: PLATINUM, pendingUpgradePaymentId: OTHER_CHARGE_ID },
    rowAfter: { tier: PRO, pendingTier: PLATINUM, pendingUpgradePaymentId: OTHER_CHARGE_ID },
  },
];

describe('platform-checkout-service: conditional writes of a tier change (review round 3)', () => {
  let world;
  let trainerId;
  let httpClient;

  const seedPaidPlan = (tier, overrides = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES[tier].monthly,
        cpfCnpj: VALID_CPF,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        pendingUpgradePaymentId: null,
        ...overrides,
      },
    }));
  };

  const changeWith = (prisma, tier) => changeTier(prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const prismaLosingTheRaceTo = (concurrentData) =>
    prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, concurrentData));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(HALFWAY);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling();
    asaasClient.createPayment.mockResolvedValue({ id: NEW_CHARGE_ID, invoiceUrl: `https://sandbox.asaas.com/i/${NEW_CHARGE_ID}` });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'QR', payload: 'PIX-COPY-PASTE' });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(CHANGES_WHILE_THE_CHARGE_IS_CREATED)(
    'upgrade whose row changes while Asaas creates the charge: $label',
    ({ concurrentData, rowAfter }) => {
      beforeEach(() => {
        seedPaidPlan(PRO);
        asaasClient.createPayment.mockImplementation(async () => {
          await writeSubscription(world, trainerId, concurrentData);
          return { id: NEW_CHARGE_ID, invoiceUrl: `https://sandbox.asaas.com/i/${NEW_CHARGE_ID}` };
        });
      });

      it('should answer 409 resource.conflict (PLATFORM_PLAN_CHANGE_NOT_ALLOWED)', async () => {
        await expect(changeWith(world.prisma, PLATINUM)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
      });

      it('should not store its charge on the row', async () => {
        await changeWith(world.prisma, PLATINUM).catch(() => {});

        expect(storedSubscription()).toMatchObject(rowAfter);
      });

      it('should delete at Asaas the charge it had just created, and only that one', async () => {
        await changeWith(world.prisma, PLATINUM).catch(() => {});

        expect(asaasClient.deletePayment).toHaveBeenCalledOnce();
        expect(asaasClient.deletePayment).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, NEW_CHARGE_ID);
      });
    },
  );

  describe('upgrade nobody races (regression guard)', () => {
    it('should store its charge on the row and keep the tier until it is paid', async () => {
      seedPaidPlan(PRO);

      await changeWith(world.prisma, PLATINUM);

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: PLATINUM, pendingUpgradePaymentId: NEW_CHARGE_ID });
      expect(asaasClient.deletePayment).not.toHaveBeenCalled();
    });
  });

  describe.each(CHANGES_BEFORE_A_FREE_UPGRADE_IS_WRITTEN)(
    'upgrade under the Asaas minimum whose row changes between the read and the write: $label',
    ({ concurrentData, rowAfter }) => {
      let prisma;

      beforeEach(() => {
        vi.setSystemTime(ONE_HOUR_BEFORE_PERIOD_END);
        seedPaidPlan(PRO);
        prisma = prismaLosingTheRaceTo(concurrentData);
      });

      it('should answer 409 resource.conflict (PLATFORM_PLAN_CHANGE_NOT_ALLOWED)', async () => {
        await expect(changeWith(prisma, PLATINUM)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
      });

      it('should not overwrite what the other writer stored', async () => {
        await changeWith(prisma, PLATINUM).catch(() => {});

        expect(storedSubscription()).toMatchObject(rowAfter);
      });
    },
  );

  describe('upgrade under the Asaas minimum nobody races (regression guard)', () => {
    it('should apply the upgrade at once with nothing to pay', async () => {
      vi.setSystemTime(ONE_HOUR_BEFORE_PERIOD_END);
      seedPaidPlan(PRO);

      await expect(changeWith(world.prisma, PLATINUM)).resolves.toMatchObject({ tier: PLATINUM, pendingTier: null, amount: 0 });

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });
  });

  describe.each(CHANGES_BEFORE_A_DOWNGRADE_IS_WRITTEN)(
    'downgrade whose row changes between the read and the write: $label',
    ({ concurrentData, rowAfter }) => {
      let prisma;

      beforeEach(() => {
        seedPaidPlan(PRO);
        prisma = prismaLosingTheRaceTo(concurrentData);
      });

      it('should answer 409 resource.conflict (PLATFORM_PLAN_CHANGE_NOT_ALLOWED)', async () => {
        await expect(changeWith(prisma, STARTER)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
      });

      it('should not overwrite what the other writer stored', async () => {
        await changeWith(prisma, STARTER).catch(() => {});

        expect(storedSubscription()).toMatchObject(rowAfter);
      });
    },
  );

  describe('downgrade nobody races (regression guard)', () => {
    it('should schedule the lower tier for the next renewal', async () => {
      seedPaidPlan(PRO);

      await expect(changeWith(world.prisma, STARTER)).resolves.toMatchObject({ tier: PRO, pendingTier: STARTER });

      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: STARTER });
    });
  });

  describe('upgrade asked after currentPeriodEnd has passed, renewal not confirmed yet', () => {
    const TIMES_AFTER_THE_PERIOD = [
      ['one hour', new Date(PERIOD_END.getTime() + HOUR_MS)],
      ['three days', new Date(PERIOD_END.getTime() + 3 * DAY_MS)],
    ];

    describe.each(TIMES_AFTER_THE_PERIOD)('%s after the period ended', (_label, now) => {
      beforeEach(() => {
        vi.setSystemTime(now);
        seedPaidPlan(PRO);
      });

      it('should answer 409 resource.conflict (PLATFORM_PLAN_CHANGE_NOT_ALLOWED)', async () => {
        await expect(changeWith(world.prisma, PLATINUM)).rejects.toMatchObject(CHANGE_NOT_ALLOWED);
      });

      it('should call Asaas for nothing', async () => {
        await changeWith(world.prisma, PLATINUM).catch(() => {});

        expect(asaasClient.createPayment).not.toHaveBeenCalled();
        expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      });

      it('should leave the tier and the price as they were', async () => {
        await changeWith(world.prisma, PLATINUM).catch(() => {});

        expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, pendingUpgradePaymentId: null });
        expect(Number(storedSubscription().priceAmount)).toBeCloseTo(LIST_PRICES.PRO.monthly, 2);
      });
    });

    it('should still upgrade one day before the period ends (regression guard)', async () => {
      vi.setSystemTime(ONE_DAY_BEFORE_PERIOD_END);
      seedPaidPlan(PRO);

      await expect(changeWith(world.prisma, PLATINUM)).resolves.toMatchObject({ tier: PLATINUM });

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });
  });
});
