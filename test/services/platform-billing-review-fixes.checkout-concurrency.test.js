import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { AppError } from '../../src/errors/app-error.js';
import { createCheckout } from '../../src/services/asaas-subscription-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import {
  ASAAS_CONFIG,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-03-15T15:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_race_1';
const OLD_PENDING_SUBSCRIPTION_ID = 'sub_race_old';
const NEW_SUBSCRIPTION_ID = 'sub_race_new';
const CONFLICT = 409;
const FULFILLED = 'fulfilled';
const REJECTED = 'rejected';

const STARTING_ROWS = [
  ['a FREE trainer with no checkout', { tier: FREE, status: ACTIVE, asaasCustomerId: ASAAS_CUSTOMER_ID, cpfCnpj: VALID_CPF }],
  [
    'a FREE trainer with a pending checkout',
    {
      tier: FREE,
      status: ACTIVE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: OLD_PENDING_SUBSCRIPTION_ID,
      checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      cpfCnpj: VALID_CPF,
    },
  ],
];

// Builds the failure of a database write, as the service would see it from Prisma.
function databaseFailure() {
  return new AppError({ httpStatus: 500, error: 'DATABASE_DOWN', messageCode: 'server.internal', message: 'write failed' });
}

describe('createCheckout concurrency with platform billing on (review fixes)', () => {
  let world;
  let trainerId;
  let httpClient;
  let aliveAtAsaas;

  const checkoutWith = (prisma, tier = PRO) =>
    createCheckout(prisma, ASAAS_CONFIG, httpClient, {
      trainerId,
      tier,
      billingType: ASAAS_BILLING_TYPES.PIX,
      billingCycle: MONTHLY,
      cpfCnpj: VALID_CPF,
    });

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling();
    aliveAtAsaas = new Set();
    let created = 0;
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
    asaasClient.createSubscription.mockImplementation(async () => {
      created += 1;
      const id = `${NEW_SUBSCRIPTION_ID}_${created}`;
      aliveAtAsaas.add(id);
      return { id };
    });
    asaasClient.deleteSubscription.mockImplementation(async (_httpClient, _config, asaasSubscriptionId) => {
      aliveAtAsaas.delete(asaasSubscriptionId);
      return { deleted: true };
    });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(STARTING_ROWS)('two checkouts submitted at the same time by %s', (_label, subscription) => {
    let outcomes;

    beforeEach(async () => {
      ({ trainerId } = seedTrainer(world, { subscription }));
      if (subscription.asaasSubscriptionId) aliveAtAsaas.add(subscription.asaasSubscriptionId);
      const prisma = wrapBillingPrisma(world.prisma, { serializeTransactions: true });

      outcomes = await Promise.allSettled([checkoutWith(prisma, PRO), checkoutWith(prisma, PLATINUM)]);
    });

    it('should leave exactly one subscription alive at Asaas', () => {
      expect([...aliveAtAsaas]).toHaveLength(1);
    });

    it('should leave the row pointing at the subscription that survived', () => {
      const [survivor] = [...aliveAtAsaas];

      expect(aliveAtAsaas.size).toBe(1);
      expect(storedSubscription().asaasSubscriptionId).toBe(survivor);
    });

    it('should not keep the checkout that was pending before', () => {
      expect(aliveAtAsaas.size).toBe(1);
      expect(aliveAtAsaas.has(OLD_PENDING_SUBSCRIPTION_ID)).toBe(false);
    });

    it('should let one checkout through and refuse the other only with a 409', () => {
      const refusals = outcomes.filter((outcome) => outcome.status === REJECTED).map((outcome) => outcome.reason?.httpStatus);

      expect(aliveAtAsaas.size).toBe(1);
      expect(outcomes.some((outcome) => outcome.status === FULFILLED)).toBe(true);
      expect(refusals.every((httpStatus) => httpStatus === CONFLICT)).toBe(true);
    });
  });

  describe('when the database write fails after Asaas created the subscription', () => {
    let failure;
    let prisma;

    beforeEach(() => {
      ({ trainerId } = seedTrainer(world, {
        subscription: { tier: FREE, status: ACTIVE, asaasCustomerId: ASAAS_CUSTOMER_ID, cpfCnpj: VALID_CPF },
      }));
      failure = databaseFailure();
      asaasClient.createSubscription.mockResolvedValue({ id: NEW_SUBSCRIPTION_ID });
      const failWhenLinkingTheNewSubscription = (original, args) =>
        args?.data?.asaasSubscriptionId === NEW_SUBSCRIPTION_ID ? Promise.reject(failure) : original(args);
      prisma = wrapBillingPrisma(world.prisma, {
        overrides: {
          platformSubscription: {
            update: failWhenLinkingTheNewSubscription,
            updateMany: failWhenLinkingTheNewSubscription,
            upsert: (original, args) =>
              args?.update?.asaasSubscriptionId === NEW_SUBSCRIPTION_ID ? Promise.reject(failure) : original(args),
          },
        },
      });
    });

    it('should delete the new subscription at Asaas', async () => {
      await checkoutWith(prisma).catch(() => {});

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, NEW_SUBSCRIPTION_ID);
    });

    it('should let the write failure reach the caller', async () => {
      await expect(checkoutWith(prisma)).rejects.toBe(failure);
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, NEW_SUBSCRIPTION_ID);
    });

    it('should not leave the row pointing at the deleted subscription', async () => {
      await checkoutWith(prisma).catch(() => {});

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, NEW_SUBSCRIPTION_ID);
      expect(storedSubscription().asaasSubscriptionId).toBeNull();
    });
  });
});
