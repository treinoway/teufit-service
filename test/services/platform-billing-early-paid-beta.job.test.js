import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_CYCLES,
  ASAAS_UNLINK_DATA,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import { writeSubscription } from '../helpers/platform-billing-review3-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_PRICES,
  activeStudentIds,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_PERIOD_END_MONTHLY,
  PAID_PERIOD_START,
  PRO_STUDENT_CAP,
  betaRowPaidEarly,
  betaRowWithOpenCheckout,
  firstChargeOf,
  mostRecentlyActiveIds,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const SUMMARY_KEY = 'betaPlansStarted';
const DAY_AFTER_BETA_END = new Date(BETA_END.getTime() + DAY_MS);
const DAY_BEFORE_PERIOD_START = new Date(PAID_PERIOD_START.getTime() - DAY_MS);
const DAY_AFTER_PERIOD_START = new Date(PAID_PERIOD_START.getTime() + DAY_MS);
const OTHER_ASAAS_SUBSCRIPTION_ID = 'sub_early_beta_2';
const MOMENTS_THE_PAID_PERIOD_HAS_STARTED = [
  ['at the very start of the paid period', PAID_PERIOD_START],
  ['a day into the paid period', DAY_AFTER_PERIOD_START],
];
const MOMENTS_BEFORE_THE_PAID_PERIOD = [
  ['on the day of the payment', PAID_EARLY_AT],
  ['after BETA_END_DATE has passed', DAY_AFTER_BETA_END],
  ['a day before the paid period', DAY_BEFORE_PERIOD_START],
];
const WRITES_THAT_TAKE_THE_PENDING_PLAN_AWAY = [
  {
    label: 'an admin grants DIAMOND',
    write: { tier: DIAMOND, pendingTier: null, pendingUpgradePaymentId: null, cancelAtPeriodEnd: false },
    expected: { tier: DIAMOND, pendingTier: null },
  },
  {
    label: 'the Asaas subscription is deleted and the row unlinked',
    write: { ...ASAAS_UNLINK_DATA, billingCycle: null, priceAmount: null, pendingTier: null, pendingUpgradePaymentId: null },
    expected: { pendingTier: null, asaasSubscriptionId: null },
  },
];

describe('runPlatformBillingJob: BETA rows whose first charge was paid early', () => {
  let world;
  let trainerId;
  let emailHandler;
  let httpClient;
  let logger;

  const seedPlan = (subscription, key = 'a') => {
    ({ trainerId } = seedTrainer(world, { key, subscription }));
    return trainerId;
  };

  const storedSubscription = (ofTrainerId = trainerId) => world.row('platformSubscription', { trainerId: ofTrainerId });

  const runJobAt = (now, prisma = world.prisma) => {
    vi.setSystemTime(now);
    return runPlatformBillingJob(prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient, emailHandler, logger });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PAID_EARLY_AT);
    world = createBillingWorld();
    emailHandler = createBillingEmailHandler();
    httpClient = vi.fn();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(MOMENTS_THE_PAID_PERIOD_HAS_STARTED)('%s', (_label, now) => {
    beforeEach(() => {
      seedPlan(betaRowPaidEarly());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
    });

    it('should move the row to the pending tier and clear it', async () => {
      await runJobAt(now);

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should keep the Asaas subscription, the billing terms and the paid period', async () => {
      await runJobAt(now);

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID,
        checkoutPendingSince: null,
        billingCycle: MONTHLY,
        priceAmount: FOUNDER_PRO_MONTHLY,
        founderPricing: true,
        cancelAtPeriodEnd: false,
        currentPeriodStart: PAID_PERIOD_START,
        currentPeriodEnd: PAID_PERIOD_END_MONTHLY,
      });
    });

    it('should keep only the most recently active students up to the cap of the new tier', async () => {
      await runJobAt(now);

      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PRO_STUDENT_CAP));
    });

    it('should answer the limits of the new tier in getTrainerPlan', async () => {
      await runJobAt(now);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: PRO, status: ACTIVE, limits: PLAN_LIMITS.PRO });
    });

    it(`should report the row under ${SUMMARY_KEY}`, async () => {
      const summary = await runJobAt(now);

      expect(summary[SUMMARY_KEY]).toBe(1);
    });

    it('should not report the row as a beta that ended', async () => {
      const summary = await runJobAt(now);

      expect(summary.betaEnded).toBe(0);
      expect(storedSubscription().tier).toBe(PRO);
    });
  });

  describe('counting', () => {
    it(`should report 0 under ${SUMMARY_KEY} when no BETA row is waiting for its paid period`, async () => {
      seedPlan({ tier: BETA });

      const summary = await runJobAt(PAID_EARLY_AT);

      expect(summary[SUMMARY_KEY]).toBe(0);
    });

    it('should start every BETA row whose paid period has begun', async () => {
      const first = seedPlan(betaRowPaidEarly(), 'first');
      const second = seedPlan(betaRowPaidEarly({ asaasSubscriptionId: OTHER_ASAAS_SUBSCRIPTION_ID, pendingTier: PLATINUM }), 'second');

      const summary = await runJobAt(PAID_PERIOD_START);

      expect(summary[SUMMARY_KEY]).toBe(2);
      expect(storedSubscription(first)).toMatchObject({ tier: PRO, pendingTier: null });
      expect(storedSubscription(second)).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });

    it('should start the plan only once across two runs', async () => {
      seedPlan(betaRowPaidEarly());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      await runJobAt(PAID_PERIOD_START);

      const secondRun = await runJobAt(DAY_AFTER_PERIOD_START);

      expect(secondRun[SUMMARY_KEY]).toBe(0);
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID });
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PRO_STUDENT_CAP));
    });
  });

  describe.each(MOMENTS_BEFORE_THE_PAID_PERIOD)('before the paid period starts: %s', (_label, now) => {
    beforeEach(() => {
      seedPlan(betaRowPaidEarly());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
    });

    it('should leave the row on BETA with the bought tier pending and its Asaas link', async () => {
      const before = storedSubscription();

      await runJobAt(now);

      expect(storedSubscription()).toEqual(before);
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should pause no student', async () => {
      await runJobAt(now);

      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should send no email and end no beta for the row', async () => {
      const summary = await runJobAt(now);

      expect(summary.betaEnded).toBe(0);
      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
      expect(emailHandler.sendPlatformBetaEndingEmail).not.toHaveBeenCalled();
    });

    it(`should report 0 under ${SUMMARY_KEY}`, async () => {
      const summary = await runJobAt(now);

      expect(summary[SUMMARY_KEY]).toBe(0);
    });
  });

  describe.each(WRITES_THAT_TAKE_THE_PENDING_PLAN_AWAY)(
    'the row changes between the read and the write of the job: $label',
    ({ write, expected }) => {
      let prisma;
      let raced;

      beforeEach(() => {
        seedPlan(betaRowPaidEarly());
        seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
        raced = false;
        const writeAfterTheJobReadsTheRow = async (original, args) => {
          const rows = await original(args);
          if (!raced && rows.some((row) => row.trainerId === trainerId)) {
            raced = true;
            await writeSubscription(world, trainerId, write);
          }
          return rows;
        };
        prisma = wrapBillingPrisma(world.prisma, { overrides: { platformSubscription: { findMany: writeAfterTheJobReadsTheRow } } });
      });

      it('should read the row as one whose paid period has begun', async () => {
        await runJobAt(PAID_PERIOD_START, prisma);

        expect(raced).toBe(true);
      });

      it('should not apply the pending tier it read', async () => {
        await runJobAt(PAID_PERIOD_START, prisma);

        expect(storedSubscription()).toMatchObject(expected);
        expect(storedSubscription().tier).not.toBe(PRO);
      });
    },
  );

  describe('early payment followed by the job', () => {
    beforeEach(async () => {
      seedPlan(betaRowWithOpenCheckout());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      await handleWebhookEvent(
        world.prisma,
        { event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: firstChargeOf(trainerId) },
        logger,
        { config: ASAAS_CONFIG, httpClient },
      );
    });

    it('should keep every student active on BETA until the paid period starts', async () => {
      await runJobAt(DAY_BEFORE_PERIOD_START);

      expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO });
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should start the bought plan and enforce its cap once the paid period starts', async () => {
      await runJobAt(PAID_PERIOD_START);

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null });
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PRO_STUDENT_CAP));
    });
  });

  describe('regression guards: rows the new step must not touch', () => {
    it('should leave a paid plan with a scheduled downgrade on its tier', async () => {
      seedPlan(betaRowPaidEarly({ tier: PLATINUM, priceAmount: FOUNDER_PRICES.PLATINUM.monthly }));
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);

      await runJobAt(DAY_AFTER_PERIOD_START);

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: PRO });
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should leave a BETA row whose scheduled first charge was never paid untouched, even after the beta', async () => {
      seedPlan(betaRowWithOpenCheckout());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      const before = storedSubscription();

      await runJobAt(DAY_AFTER_PERIOD_START);

      expect(storedSubscription()).toEqual(before);
      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should still move a BETA row that never checked out to FREE once the beta ends', async () => {
      seedPlan({ tier: BETA });
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);

      const summary = await runJobAt(DAY_AFTER_BETA_END);

      expect(summary.betaEnded).toBe(1);
      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE });
      expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PLAN_LIMITS.FREE.studentCap));
    });

    it('should still keep a BETA row that never checked out before the beta ends', async () => {
      seedPlan({ tier: BETA });

      await runJobAt(PAID_EARLY_AT);

      expect(storedSubscription()).toMatchObject({ tier: BETA, status: ACTIVE, pendingTier: null });
    });
  });
});
