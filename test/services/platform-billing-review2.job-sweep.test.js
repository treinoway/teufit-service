import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_CYCLES,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  DAY_MS,
  HOUR_MS,
  LIST_PRICES,
  VALID_CPF,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { createStripeFake } from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_review2_sweep_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review2_sweep_1';
const STUDENT_COUNT = 5;
const MOST_RECENT_STUDENTS = ['student-1', 'student-2', 'student-3'];
const PERIOD_STILL_RUNNING = new Date(NOW.getTime() + 20 * DAY_MS);

const ROWS_LEFT_WITHOUT_BILLING = [
  [
    'a PRO plan that kept its cycle and price after losing the Asaas link',
    { tier: PRO, billingCycle: MONTHLY, priceAmount: LIST_PRICES.PRO.monthly, asaasCustomerId: ASAAS_CUSTOMER_ID, cpfCnpj: VALID_CPF },
  ],
  [
    'a yearly STARTER plan with no Asaas link',
    { tier: STARTER, billingCycle: YEARLY, priceAmount: LIST_PRICES.STARTER.yearly, asaasCustomerId: ASAAS_CUSTOMER_ID },
  ],
  [
    'a DIAMOND plan written by a payment confirmed after the downgrade (price and period, no cycle, no link)',
    {
      tier: DIAMOND,
      billingCycle: null,
      priceAmount: LIST_PRICES.DIAMOND.monthly,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      currentPeriodStart: NOW,
      currentPeriodEnd: PERIOD_STILL_RUNNING,
    },
  ],
];

const ROWS_THE_SWEEP_LEAVES_ALONE = [
  ['a PRO tier granted by an admin (no cycle, no price)', { tier: PRO, status: ACTIVE }],
  ['a DIAMOND tier granted by an admin to a known Asaas customer', { tier: DIAMOND, status: ACTIVE, asaasCustomerId: ASAAS_CUSTOMER_ID, cpfCnpj: VALID_CPF }],
  [
    'a DIAMOND trial that still runs',
    { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS), billingCycle: MONTHLY, priceAmount: LIST_PRICES.PRO.monthly },
  ],
  [
    'a PRO tier with a checkout opened an hour ago',
    {
      tier: PRO,
      status: ACTIVE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
      checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.DIAMOND.monthly,
    },
  ],
  [
    'a PRO tier with a Stripe checkout session open',
    {
      tier: PRO,
      status: ACTIVE,
      stripeCustomerId: 'cus_stripe_sweep',
      stripeCheckoutSessionId: 'cs_stripe_sweep',
      checkoutPendingSince: new Date(NOW.getTime() - HOUR_MS),
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.DIAMOND.monthly,
    },
  ],
  [
    'a paid PRO plan linked to its Stripe subscription',
    {
      tier: PRO,
      status: ACTIVE,
      stripeCustomerId: 'cus_stripe_sweep',
      stripeSubscriptionId: 'sub_stripe_sweep',
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      currentPeriodEnd: PERIOD_STILL_RUNNING,
    },
  ],
  [
    'a PRO tier whose checkout is being opened right now (claimed, not linked yet)',
    { tier: PRO, status: ACTIVE, checkoutPendingSince: new Date(NOW.getTime() - 1000), billingCycle: MONTHLY, priceAmount: LIST_PRICES.PRO.monthly },
  ],
  [
    'a paid PRO plan linked to its Asaas subscription',
    {
      tier: PRO,
      status: ACTIVE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      currentPeriodEnd: PERIOD_STILL_RUNNING,
    },
  ],
];

describe('runPlatformBillingJob sweep of paid tiers without a provider link (review round 2)', () => {
  let world;
  let trainerId;
  let emailHandler;
  let logger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
    for (let index = 0; index < STUDENT_COUNT; index += 1) {
      seedStudent(world, trainerId, `student-${index + 1}`, { lastWorkoutAt: new Date(NOW.getTime() - (index + 1) * DAY_MS) });
    }
  };

  const subscriptionRow = () => world.row('platformSubscription', { trainerId });

  const runJob = () => runPlatformBillingJob(world.prisma, { now: NOW, stripe: createStripeFake(), emailHandler, logger });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(ROWS_LEFT_WITHOUT_BILLING)('%s', (_label, subscription) => {
    beforeEach(() => {
      seedPlan({ status: ACTIVE, ...subscription });
    });

    it('should move the subscription to FREE', async () => {
      await runJob();

      expect(subscriptionRow()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: null });
    });

    it('should forget the cycle and the price', async () => {
      await runJob();

      expect(subscriptionRow()).toMatchObject({ tier: FREE, billingCycle: null, priceAmount: null });
    });

    it('should keep only the most recently active students up to the FREE cap', async () => {
      await runJob();

      expect(MOST_RECENT_STUDENTS).toHaveLength(PLAN_LIMITS.FREE.studentCap);
      expect(activeStudentIds(world, trainerId)).toEqual(MOST_RECENT_STUDENTS);
    });

    it('should stay on FREE when the job runs again', async () => {
      await runJob();
      await runJob();

      expect(subscriptionRow().tier).toBe(FREE);
    });

    it('should leave the row alone with platform billing off', async () => {
      setBillingConfig({ enabled: false });

      await runJob();

      expect(subscriptionRow()).toMatchObject({ tier: subscription.tier, status: ACTIVE });
      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENT_COUNT);
    });
  });

  describe.each(ROWS_THE_SWEEP_LEAVES_ALONE)('%s', (_label, subscription) => {
    beforeEach(() => {
      seedPlan(subscription);
    });

    it('should keep the tier and the status', async () => {
      await runJob();

      expect(subscriptionRow()).toMatchObject({ tier: subscription.tier, status: subscription.status });
    });

    it('should keep every student active', async () => {
      await runJob();

      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENT_COUNT);
    });
  });
});
