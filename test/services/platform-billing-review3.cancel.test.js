import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { cancelAtPeriodEnd } from '../../src/services/asaas-subscription-service.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  LIST_PRICES,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  MOVED_TO_FREE,
  RESOURCE_CONFLICT,
  prismaWithWriteAfterFirstRead,
  writeSubscription,
} from '../helpers/platform-billing-review3-world.js';

const { FREE, PRO } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-04-16T12:00:00.000Z');
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review3_cancel_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review3_cancel_1';
const NEWER_SUBSCRIPTION_ID = 'sub_review3_cancel_newer';

const CHANGES_BEFORE_THE_CANCEL_IS_WRITTEN = [
  {
    label: 'the billing job moves the plan to FREE',
    concurrentData: MOVED_TO_FREE,
    rowAfter: { tier: FREE, asaasSubscriptionId: null, cancelAtPeriodEnd: false },
  },
  {
    label: 'the plan ends and a new checkout is opened on the row',
    concurrentData: { ...MOVED_TO_FREE, asaasSubscriptionId: NEWER_SUBSCRIPTION_ID, checkoutPendingSince: NOW, billingCycle: MONTHLY },
    rowAfter: { tier: FREE, asaasSubscriptionId: NEWER_SUBSCRIPTION_ID, checkoutPendingSince: NOW, cancelAtPeriodEnd: false },
  },
];

describe('asaas-subscription-service: conditional write of cancelAtPeriodEnd (review round 3)', () => {
  let world;
  let trainerId;
  let httpClient;

  const cancelWith = (prisma) => cancelAtPeriodEnd(prisma, ASAAS_CONFIG, httpClient, trainerId);

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling();
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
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
        pendingUpgradePaymentId: null,
      },
    }));
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(CHANGES_BEFORE_THE_CANCEL_IS_WRITTEN)(
    'cancel whose row changes between the read and the write: $label',
    ({ concurrentData, rowAfter }) => {
      let prisma;

      beforeEach(() => {
        prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, concurrentData));
      });

      it('should answer 409 resource.conflict', async () => {
        await expect(cancelWith(prisma)).rejects.toMatchObject(RESOURCE_CONFLICT);
      });

      it('should not schedule a cancellation on the row the other writer left', async () => {
        await cancelWith(prisma).catch(() => {});

        expect(storedSubscription()).toMatchObject(rowAfter);
      });
    },
  );

  describe('cancel nobody races (regression guard)', () => {
    it('should schedule the cancellation and answer it', async () => {
      await expect(cancelWith(world.prisma)).resolves.toMatchObject({ cancelAtPeriodEnd: true });

      expect(storedSubscription()).toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should tell Asaas to stop billing that subscription', async () => {
      await cancelWith(world.prisma);

      expect(asaasClient.cancelSubscriptionAtNextCycle).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_SUBSCRIPTION_ID);
    });
  });
});
