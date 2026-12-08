import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { STARTER, PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2027-04-16T12:00:00.000Z');
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const AFTER_THE_PERIOD = new Date(PERIOD_END.getTime() + HOUR_MS);
const ASAAS_CUSTOMER_ID = 'cus_review3_admin_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review3_admin_1';
const UPGRADE_CHARGE_ID = 'pay_review3_admin_upgrade';

const PENDING_STATES = [
  ['an upgrade awaiting its prorated charge', { pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_CHARGE_ID }],
  ['a downgrade awaiting the renewal', { pendingTier: STARTER }],
];

describe('admin-trainer-service: tier grant on a row with a pending change or a scheduled cancellation (review round 3)', () => {
  let world;
  let trainerId;
  let httpClient;

  const seedPaidPlan = (overrides = {}) => {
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
        ...overrides,
      },
    }));
  };

  const grant = (tier) => setTrainerTier(world.prisma, { trainerId, tier });

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const runJobAt = (now) => {
    vi.setSystemTime(now);
    return runPlatformBillingJob(world.prisma, {
      now,
      asaasConfig: ASAAS_CONFIG,
      httpClient,
      emailHandler: createBillingEmailHandler(),
      logger: createLogger(),
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(PENDING_STATES)('row with %s', (_label, pendingState) => {
    beforeEach(() => {
      seedPaidPlan(pendingState);
    });

    it.each([DIAMOND, STARTER])('should clear the pending change when the admin grants %s', async (tier) => {
      await grant(tier);

      expect(storedSubscription()).toMatchObject({ tier, pendingTier: null, pendingUpgradePaymentId: null });
    });
  });

  describe('row with a cancellation scheduled for the end of the period', () => {
    beforeEach(() => {
      seedPaidPlan({ cancelAtPeriodEnd: true });
    });

    it.each([DIAMOND, STARTER])('should clear the scheduled cancellation when the admin grants %s', async (tier) => {
      await grant(tier);

      expect(storedSubscription()).toMatchObject({ tier, cancelAtPeriodEnd: false });
    });

    it('should keep the granted tier when the billing job runs after that period', async () => {
      await grant(DIAMOND);

      await runJobAt(AFTER_THE_PERIOD);

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: ACTIVE });
    });
  });

  describe('row with nothing pending (regression guard)', () => {
    it('should write the granted tier and answer the change', async () => {
      seedPaidPlan();

      await expect(grant(DIAMOND)).resolves.toMatchObject({ previousTier: PRO, tier: DIAMOND, changed: true });

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: ACTIVE, pendingTier: null, cancelAtPeriodEnd: false });
    });
  });
});
