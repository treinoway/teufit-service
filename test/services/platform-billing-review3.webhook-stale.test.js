import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  DAY_MS,
  FOUNDER_PRICES,
  LIST_PRICES,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import { prismaWithWriteAfterFirstRead, writeSubscription } from '../helpers/platform-billing-review3-world.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { PENDING, CONFIRMED, OVERDUE } = ASAAS_PAYMENT_STATUSES;
const NOW = new Date('2027-04-20T15:00:00.000Z');
const PAID_AT = new Date(NOW.getTime() - 2 * DAY_MS);
const DUE_DATE = '2027-04-17';
const ASAAS_CUSTOMER_ID = 'cus_review3_stale_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_review3_stale_1';
const NEWER_SUBSCRIPTION_ID = 'sub_review3_stale_newer';
const PAYMENT_ID = 'pay_review3_stale_1';
const UPGRADE_CHARGE_ID = 'pay_review3_stale_upgrade';

describe('asaas-webhook-service: stale and out-of-order events (review round 3)', () => {
  let world;
  let trainerId;
  let httpClient;
  let logger;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: { asaasCustomerId: ASAAS_CUSTOMER_ID, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, pendingUpgradePaymentId: null, ...subscription },
    }));
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = () => world.row('platformSubscriptionPayment', { asaasPaymentId: PAYMENT_ID });

  const deliverWith = (prisma, event) => handleWebhookEvent(prisma, event, logger, { config: ASAAS_CONFIG, httpClient });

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

  describe('PAYMENT_OVERDUE', () => {
    const chargeOfThePlan = () => ({
      id: PAYMENT_ID,
      subscription: ASAAS_SUBSCRIPTION_ID,
      customer: ASAAS_CUSTOMER_ID,
      value: LIST_PRICES.PRO.monthly,
      dueDate: DUE_DATE,
      billingType: ASAAS_BILLING_TYPES.PIX,
      externalReference: `tier:${PRO}:trainer:${trainerId}`,
    });

    const overdueEvent = () => ({ event: ASAAS_WEBHOOK_EVENTS.PAYMENT_OVERDUE, payment: chargeOfThePlan() });

    const seedPaymentRow = (status, paidAt = null) =>
      world.insert('platformSubscriptionPayment', {
        subscriptionId: storedSubscription().id,
        asaasPaymentId: PAYMENT_ID,
        amount: LIST_PRICES.PRO.monthly,
        status,
        paidAt,
        dueDate: new Date(DUE_DATE),
        billingType: ASAAS_BILLING_TYPES.PIX,
      });

    beforeEach(() => {
      seedPlan({ tier: PRO, status: ACTIVE, billingCycle: MONTHLY, priceAmount: LIST_PRICES.PRO.monthly, currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY_MS) });
    });

    describe('arriving after the payment was already confirmed', () => {
      beforeEach(() => {
        seedPaymentRow(CONFIRMED, PAID_AT);
      });

      it('should still acknowledge the event', async () => {
        await expect(deliverWith(world.prisma, overdueEvent())).resolves.toBe(true);
      });

      it('should keep the payment row CONFIRMED', async () => {
        await deliverWith(world.prisma, overdueEvent());

        expect(storedPayment()).toMatchObject({ status: CONFIRMED, paidAt: PAID_AT });
      });

      it('should not put the paying trainer PAST_DUE', async () => {
        await deliverWith(world.prisma, overdueEvent());

        expect(storedSubscription()).toMatchObject({ status: ACTIVE, pastDueSince: null });
      });
    });

    describe('when the confirmation of the same payment lands between its read and its write', () => {
      let prisma;

      beforeEach(() => {
        seedPaymentRow(PENDING);
        prisma = prismaWithWriteAfterFirstRead(world, () =>
          deliverWith(world.prisma, { event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: chargeOfThePlan() }),
        );
      });

      it('should keep the payment row CONFIRMED', async () => {
        await deliverWith(prisma, overdueEvent());

        expect(storedPayment()).toMatchObject({ status: CONFIRMED });
      });

      it('should not put the paying trainer PAST_DUE', async () => {
        await deliverWith(prisma, overdueEvent());

        expect(storedSubscription()).toMatchObject({ status: ACTIVE, pastDueSince: null });
      });
    });

    describe('for a payment that is still unpaid (regression guard)', () => {
      it('should turn a PENDING payment row OVERDUE and the plan PAST_DUE', async () => {
        seedPaymentRow(PENDING);

        await deliverWith(world.prisma, overdueEvent());

        expect(storedPayment()).toMatchObject({ status: OVERDUE });
        expect(storedSubscription()).toMatchObject({ tier: PRO, status: PAST_DUE, pastDueSince: NOW });
      });

      it('should create the payment row as OVERDUE when PAYMENT_CREATED never arrived', async () => {
        await deliverWith(world.prisma, overdueEvent());

        expect(storedPayment()).toMatchObject({ status: OVERDUE, subscriptionId: storedSubscription().id });
        expect(storedSubscription()).toMatchObject({ status: PAST_DUE, pastDueSince: NOW });
      });
    });
  });

  describe.each([BETA, FREE])('SUBSCRIPTION_DELETED for a %s row that carries an Asaas checkout', (tier) => {
    const deletedEvent = () => ({ event: ASAAS_WEBHOOK_EVENTS.SUBSCRIPTION_DELETED, subscription: { id: ASAAS_SUBSCRIPTION_ID } });

    const runJob = () =>
      runPlatformBillingJob(world.prisma, {
        now: NOW,
        asaasConfig: ASAAS_CONFIG,
        httpClient,
        emailHandler: createBillingEmailHandler(),
        logger: createLogger(),
      });

    beforeEach(() => {
      seedPlan({
        tier,
        status: ACTIVE,
        checkoutPendingSince: new Date(NOW.getTime() - DAY_MS),
        billingCycle: MONTHLY,
        priceAmount: FOUNDER_PRICES.PRO.monthly,
      });
    });

    it('should keep the tier and drop the Asaas link and the open checkout (regression guard)', async () => {
      await deliverWith(world.prisma, deletedEvent());

      expect(storedSubscription()).toMatchObject({ tier, status: ACTIVE, asaasSubscriptionId: null, checkoutPendingSince: null });
    });

    it('should clear the billing terms the checkout wrote', async () => {
      await deliverWith(world.prisma, deletedEvent());

      expect(storedSubscription()).toMatchObject({ billingCycle: null, priceAmount: null });
    });

    it('should clear a pending change left on the row', async () => {
      await writeSubscription(world, trainerId, { pendingTier: PRO, pendingUpgradePaymentId: UPGRADE_CHARGE_ID });

      await deliverWith(world.prisma, deletedEvent());

      expect(storedSubscription()).toMatchObject({ pendingTier: null, pendingUpgradePaymentId: null });
    });

    it('should let a later admin grant of a paid tier survive the billing job', async () => {
      await deliverWith(world.prisma, deletedEvent());
      await setTrainerTier(world.prisma, { trainerId, tier: PRO });

      await runJob();

      expect(storedSubscription()).toMatchObject({ tier: PRO, status: ACTIVE });
    });

    it('should not touch a newer checkout that replaced the deleted one between the read and the write', async () => {
      const newerCheckout = {
        asaasSubscriptionId: NEWER_SUBSCRIPTION_ID,
        checkoutPendingSince: NOW,
        billingCycle: YEARLY,
        priceAmount: LIST_PRICES.PRO.yearly,
      };
      const prisma = prismaWithWriteAfterFirstRead(world, () => writeSubscription(world, trainerId, newerCheckout));

      await deliverWith(prisma, deletedEvent());

      expect(storedSubscription()).toMatchObject({ tier, ...newerCheckout });
    });
  });
});
