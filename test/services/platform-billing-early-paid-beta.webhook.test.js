import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_PRICES,
  HOUR_MS,
  LIST_PRICES,
  activeStudentIds,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import {
  DAY_AFTER_PAYING,
  DAY_BEFORE_PAYING,
  EARLY_ASAAS_SUBSCRIPTION_ID,
  EARLY_INVOICE_URL,
  EARLY_PAYMENT_ID,
  FIRST_DUE_DATE,
  FOUNDER_PRO_MONTHLY,
  FOUNDER_STUDENT_COUNT,
  PAID_EARLY_AT,
  PAID_EARLY_DAY,
  PAID_PERIOD_END_MONTHLY,
  PAID_PERIOD_END_YEARLY,
  PAID_PERIOD_START,
  PRO_STUDENT_CAP,
  betaRowWithOpenCheckout,
  firstChargeOf,
  mostRecentlyActiveIds,
  seedStudentsByRecency,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { PAYMENT_CONFIRMED, PAYMENT_RECEIVED, PAYMENT_CREATED } = ASAAS_WEBHOOK_EVENTS;
const PAID_EVENTS = [PAYMENT_CONFIRMED, PAYMENT_RECEIVED];
const RENEWAL_PAYMENT_ID = 'pay_early_beta_renewal_1';
const RENEWAL_DUE_DATE = '2027-01-04';
const RENEWAL_PERIOD_START = new Date(`${RENEWAL_DUE_DATE}T00:00:00.000Z`);
const RENEWAL_PERIOD_END = new Date('2027-02-04T00:00:00.000Z');
const RUNNING_PERIOD_START = new Date('2026-12-04T00:00:00.000Z');
const TRIAL_DAYS_LEFT = 3;
const DUE_DAYS_THAT_ALREADY_STARTED = [
  ['today', PAID_EARLY_DAY],
  ['yesterday', DAY_BEFORE_PAYING],
];

describe('first charge of a BETA checkout confirmed before the paid period starts', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId = EARLY_PAYMENT_ID) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const deliver = (event, payment) =>
    handleWebhookEvent(world.prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const confirmFirstCharge = (overrides = {}, event = PAYMENT_CONFIRMED) => deliver(event, firstChargeOf(trainerId, overrides));

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PAID_EARLY_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(PAID_EVENTS)('%s for a charge due after the beta, paid today', (event) => {
    beforeEach(() => {
      seedPlan(betaRowWithOpenCheckout());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
    });

    it('should keep the tier BETA and the status ACTIVE', async () => {
      await confirmFirstCharge({}, event);

      expect(storedSubscription()).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should store the bought tier as the pending tier, with no upgrade charge', async () => {
      await confirmFirstCharge({}, event);

      expect(storedSubscription()).toMatchObject({ pendingTier: PRO, pendingUpgradePaymentId: null });
    });

    it('should pause no student', async () => {
      await confirmFirstCharge({}, event);

      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should keep answering the BETA limits in getTrainerPlan', async () => {
      await confirmFirstCharge({}, event);

      const plan = await getTrainerPlan(world.prisma, trainerId);

      expect(plan).toMatchObject({ tier: BETA, status: ACTIVE, limits: PLAN_LIMITS.BETA });
    });

    it('should record the payment as CONFIRMED with paidAt and the invoice link', async () => {
      await confirmFirstCharge({}, event);

      expect(storedPayment()).toMatchObject({
        subscriptionId: storedSubscription().id,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        paidAt: PAID_EARLY_AT,
        invoiceUrl: EARLY_INVOICE_URL,
        dueDate: PAID_PERIOD_START,
        billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
      });
    });

    it('should clear the pending checkout and keep the Asaas link and the terms the checkout stored', async () => {
      await confirmFirstCharge({}, event);

      expect(storedSubscription()).toMatchObject({
        checkoutPendingSince: null,
        asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID,
        billingCycle: MONTHLY,
        priceAmount: FOUNDER_PRO_MONTHLY,
        founderPricing: true,
      });
    });

    it('should set the paid period from the due date', async () => {
      await confirmFirstCharge({}, event);

      expect(storedSubscription()).toMatchObject({
        currentPeriodStart: PAID_PERIOD_START,
        currentPeriodEnd: PAID_PERIOD_END_MONTHLY,
      });
    });
  });

  describe('variations of the early payment', () => {
    it('should keep BETA when the charge is due tomorrow', async () => {
      seedPlan(betaRowWithOpenCheckout());

      await confirmFirstCharge({ dueDate: DAY_AFTER_PAYING });

      expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO, checkoutPendingSince: null });
    });

    it('should keep BETA and set a one-year period for a yearly checkout', async () => {
      seedPlan(betaRowWithOpenCheckout({ billingCycle: YEARLY, priceAmount: FOUNDER_PRICES.PRO.yearly }));

      await confirmFirstCharge({ value: FOUNDER_PRICES.PRO.yearly });

      expect(storedSubscription()).toMatchObject({
        tier: BETA,
        pendingTier: PRO,
        billingCycle: YEARLY,
        currentPeriodStart: PAID_PERIOD_START,
        currentPeriodEnd: PAID_PERIOD_END_YEARLY,
      });
    });

    it('should keep BETA when the charge row already exists as PENDING', async () => {
      seedPlan(betaRowWithOpenCheckout());
      await deliver(PAYMENT_CREATED, firstChargeOf(trainerId, { status: ASAAS_PAYMENT_STATUSES.PENDING }));

      await confirmFirstCharge();

      expect(storedPayment()).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.CONFIRMED, paidAt: PAID_EARLY_AT });
      expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO });
    });
  });

  describe.each([
    ['PAYMENT_CONFIRMED twice', PAYMENT_CONFIRMED, PAYMENT_CONFIRMED],
    ['PAYMENT_CONFIRMED then PAYMENT_RECEIVED', PAYMENT_CONFIRMED, PAYMENT_RECEIVED],
  ])('the same charge delivered as %s', (_label, firstEvent, secondEvent) => {
    beforeEach(async () => {
      seedPlan(betaRowWithOpenCheckout());
      seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      await confirmFirstCharge({}, firstEvent);
    });

    it('should leave the row as the first delivery left it: BETA with the bought tier pending', async () => {
      const afterFirstDelivery = storedSubscription();

      await confirmFirstCharge({}, secondEvent);

      expect(storedSubscription()).toEqual(afterFirstDelivery);
      expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO });
    });

    it('should still pause no student', async () => {
      await confirmFirstCharge({}, secondEvent);

      expect(activeStudentIds(world, trainerId)).toHaveLength(FOUNDER_STUDENT_COUNT);
    });

    it('should keep a single CONFIRMED payment row with its first paidAt', async () => {
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + HOUR_MS));

      await confirmFirstCharge({}, secondEvent);

      expect(world.rows('platformSubscriptionPayment')).toHaveLength(1);
      expect(storedPayment()).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.CONFIRMED, paidAt: PAID_EARLY_AT });
    });
  });

  describe('regression guards: the tier still flips at once', () => {
    describe.each(DUE_DAYS_THAT_ALREADY_STARTED)('first charge of a BETA checkout due %s', (_label, dueDate) => {
      beforeEach(() => {
        seedPlan(betaRowWithOpenCheckout());
        seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      });

      it('should move the row to the bought tier with nothing pending', async () => {
        await confirmFirstCharge({ dueDate });

        expect(storedSubscription()).toMatchObject({
          tier: PRO,
          status: ACTIVE,
          pendingTier: null,
          checkoutPendingSince: null,
          asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID,
          currentPeriodStart: new Date(`${dueDate}T00:00:00.000Z`),
        });
      });

      it('should keep only the most recently active students up to the cap of the bought tier', async () => {
        await confirmFirstCharge({ dueDate });

        expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PRO_STUDENT_CAP));
      });
    });

    describe.each([
      ['a FREE trainer', { tier: FREE, status: ACTIVE }],
      ['a trainer on the free trial', { tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(PAID_EARLY_AT.getTime() + TRIAL_DAYS_LEFT * DAY_MS) }],
    ])('first charge of the checkout of %s', (_label, startingPlan) => {
      const listPricedCheckout = { ...startingPlan, priceAmount: LIST_PRICES.PRO.monthly, founderPricing: false, founderEligibleUntil: null };
      const listPricedCharge = { value: LIST_PRICES.PRO.monthly };

      it('should move the row to the bought tier at once when the charge is due today', async () => {
        seedPlan(betaRowWithOpenCheckout(listPricedCheckout));

        await confirmFirstCharge({ ...listPricedCharge, dueDate: PAID_EARLY_DAY });

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null, checkoutPendingSince: null });
      });

      it('should move the row to the bought tier at once even when the charge is due later', async () => {
        seedPlan(betaRowWithOpenCheckout(listPricedCheckout));

        await confirmFirstCharge({ ...listPricedCharge, dueDate: FIRST_DUE_DATE });

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null, checkoutPendingSince: null });
      });
    });

    describe('renewal of a paid plan confirmed before its due date', () => {
      const paidPlan = (overrides = {}) =>
        betaRowWithOpenCheckout({
          tier: PRO,
          checkoutPendingSince: null,
          currentPeriodStart: RUNNING_PERIOD_START,
          currentPeriodEnd: RENEWAL_PERIOD_START,
          ...overrides,
        });

      const confirmRenewal = (overrides = {}) =>
        confirmFirstCharge({ id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DUE_DATE, ...overrides });

      it('should keep the tier, leave nothing pending and move the period to the renewal', async () => {
        seedPlan(paidPlan());

        await confirmRenewal();

        expect(storedSubscription()).toMatchObject({
          tier: PRO,
          status: ACTIVE,
          pendingTier: null,
          currentPeriodStart: RENEWAL_PERIOD_START,
          currentPeriodEnd: RENEWAL_PERIOD_END,
        });
      });

      it('should touch no student', async () => {
        seedPlan(paidPlan());
        seedStudentsByRecency(world, trainerId, PRO_STUDENT_CAP);

        await confirmRenewal();

        expect(activeStudentIds(world, trainerId)).toHaveLength(PRO_STUDENT_CAP);
      });
    });

    describe('renewal that carries a scheduled downgrade, due today', () => {
      beforeEach(() => {
        seedPlan(
          betaRowWithOpenCheckout({
            tier: PLATINUM,
            checkoutPendingSince: null,
            pendingTier: PRO,
            priceAmount: FOUNDER_PRICES.PLATINUM.monthly,
            currentPeriodEnd: new Date(`${PAID_EARLY_DAY}T00:00:00.000Z`),
          }),
        );
        seedStudentsByRecency(world, trainerId, FOUNDER_STUDENT_COUNT);
      });

      it('should apply the lower tier and clear the pending tier', async () => {
        await confirmFirstCharge({ id: RENEWAL_PAYMENT_ID, dueDate: PAID_EARLY_DAY });

        expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null, priceAmount: FOUNDER_PRO_MONTHLY });
      });

      it('should enforce the cap of the lower tier', async () => {
        await confirmFirstCharge({ id: RENEWAL_PAYMENT_ID, dueDate: PAID_EARLY_DAY });

        expect(activeStudentIds(world, trainerId)).toEqual(mostRecentlyActiveIds(PRO_STUDENT_CAP));
      });
    });

    describe('with platform billing off', () => {
      beforeEach(() => {
        setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      });

      it('should move a BETA row to the bought tier at once even when the charge is due later', async () => {
        seedPlan(betaRowWithOpenCheckout());

        await confirmFirstCharge();

        expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE, pendingTier: null, checkoutPendingSince: null });
      });
    });
  });
});
