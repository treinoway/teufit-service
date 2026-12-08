import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { listPlatformPayments } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  PERIOD_PAYMENT_ID,
  PERIOD_START,
  RENEWAL_DAY,
  RENEWAL_PAYMENT_ID,
  UPGRADED_AT,
  UPGRADE_PAYMENT_ID,
  paidPlanRow,
  periodChargeOf,
  rowAwaitingUpgradeCharge,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';
import {
  EARLY_PAYMENT_ID,
  PAID_EARLY_AT,
  betaRowWithOpenCheckout,
  firstChargeOf,
} from '../helpers/platform-billing-early-paid-beta.js';

const { PRO, PLATINUM, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { PENDING, CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_CREATED, PAYMENT_CONFIRMED, PAYMENT_OVERDUE, PAYMENT_REFUNDED } = ASAAS_WEBHOOK_EVENTS;
const PRO_MONTHLY_DESCRIPTION = 'Teufit PRO — Mensal';
const PRO_YEARLY_DESCRIPTION = 'Teufit PRO — Anual';
const PLATINUM_MONTHLY_DESCRIPTION = 'Teufit PLATINUM — Mensal';
const PLATINUM_UPGRADE_DESCRIPTION = 'Teufit PLATINUM — Mudança de plano';
const LEGACY_PAYMENT_ID = 'pay_qa_ux_legacy_row';
const OWN_TERMS_PAYMENT_ID = 'pay_qa_ux_own_terms';

describe('payment rows carry their own tier, cycle and upgrade flag (asaas-webhook-service, platform-plan-service listPlatformPayments)', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const storedPayment = (asaasPaymentId) => world.row('platformSubscriptionPayment', { asaasPaymentId });

  const deliver = (event, payment) =>
    handleWebhookEvent(world.prisma, { event, payment }, logger, { config: ASAAS_CONFIG, httpClient });

  const descriptionOf = async (asaasPaymentId) => {
    const { payments } = await listPlatformPayments(world.prisma, trainerId);
    const stored = storedPayment(asaasPaymentId);
    return payments.find((payment) => payment.id === stored.id)?.description;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(UPGRADED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.updateSubscription.mockResolvedValue({});
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('rows the webhook creates', () => {
    it('should store the tier of the reference, the monthly cycle and no upgrade flag on PAYMENT_CREATED', async () => {
      seedPlan(paidPlanRow(PRO));

      await deliver(PAYMENT_CREATED, periodChargeOf(trainerId, { tier: PRO, id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY }));

      expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({ status: PENDING, tier: PRO, billingCycle: MONTHLY, isUpgrade: false });
    });

    it('should store the yearly cycle of a yearly subscription on PAYMENT_CREATED', async () => {
      seedPlan(paidPlanRow(PRO, { billingCycle: YEARLY, priceAmount: LIST_PRICES.PRO.yearly }));

      await deliver(
        PAYMENT_CREATED,
        periodChargeOf(trainerId, { tier: PRO, id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY, value: LIST_PRICES.PRO.yearly }),
      );

      expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({ tier: PRO, billingCycle: YEARLY, isUpgrade: false });
    });

    it('should take the tier from the reference, not from the plan, for the renewal of a scheduled downgrade', async () => {
      seedPlan(paidPlanRow(PLATINUM, { pendingTier: PRO }));

      await deliver(PAYMENT_CREATED, periodChargeOf(trainerId, { tier: PRO, id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY }));

      expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({ tier: PRO, billingCycle: MONTHLY });
    });

    it('should leave the tier null and the upgrade flag off when the charge has no reference', async () => {
      seedPlan(paidPlanRow(PRO));

      await deliver(
        PAYMENT_CREATED,
        periodChargeOf(trainerId, { id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY, externalReference: undefined }),
      );

      expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({ tier: null, isUpgrade: false });
    });

    it('should store the tier and cycle on the row PAYMENT_CONFIRMED creates when PAYMENT_CREATED never arrived', async () => {
      seedPlan(paidPlanRow(PRO));

      await deliver(PAYMENT_CONFIRMED, periodChargeOf(trainerId, { tier: PRO }));

      expect(storedPayment(PERIOD_PAYMENT_ID)).toMatchObject({ status: CONFIRMED, tier: PRO, billingCycle: MONTHLY, isUpgrade: false });
    });

    it('should store the target tier and the upgrade flag on a confirmed upgrade charge', async () => {
      seedPlan(rowAwaitingUpgradeCharge());

      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId));

      expect(storedPayment(UPGRADE_PAYMENT_ID)).toMatchObject({ status: CONFIRMED, tier: PLATINUM, isUpgrade: true });
    });

    it('should store the tier and cycle on the row PAYMENT_OVERDUE creates when PAYMENT_CREATED never arrived', async () => {
      seedPlan(paidPlanRow(PRO));

      await deliver(PAYMENT_OVERDUE, periodChargeOf(trainerId, { tier: PRO, id: RENEWAL_PAYMENT_ID, dueDate: RENEWAL_DAY }));

      expect(storedPayment(RENEWAL_PAYMENT_ID)).toMatchObject({ tier: PRO, billingCycle: MONTHLY, isUpgrade: false });
    });
  });

  describe('descriptions in GET /trainer/platform-plan/payments', () => {
    it('should keep describing the PRO charge as PRO after the plan was upgraded to PLATINUM', async () => {
      seedPlan(rowAwaitingUpgradeCharge());
      await deliver(PAYMENT_CONFIRMED, periodChargeOf(trainerId, { tier: PRO, value: LIST_PRICES.PRO.monthly }));
      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId));

      expect(storedSubscription()).toMatchObject({ tier: PLATINUM });
      await expect(descriptionOf(PERIOD_PAYMENT_ID)).resolves.toBe(PRO_MONTHLY_DESCRIPTION);
    });

    it('should describe the upgrade charge as a plan change to PLATINUM', async () => {
      seedPlan(rowAwaitingUpgradeCharge());
      await deliver(PAYMENT_CONFIRMED, periodChargeOf(trainerId, { tier: PRO, value: LIST_PRICES.PRO.monthly }));
      await deliver(PAYMENT_CONFIRMED, upgradeChargeOf(trainerId));

      await expect(descriptionOf(UPGRADE_PAYMENT_ID)).resolves.toBe(PLATINUM_UPGRADE_DESCRIPTION);
    });

    it('should describe a charge by its own tier and cycle, not by the plan the row has today', async () => {
      seedPlan(paidPlanRow(PLATINUM));
      world.insert('platformSubscriptionPayment', {
        subscriptionId: storedSubscription().id,
        asaasPaymentId: OWN_TERMS_PAYMENT_ID,
        amount: LIST_PRICES.PRO.yearly,
        status: CONFIRMED,
        dueDate: PERIOD_START,
        paidAt: PERIOD_START,
        billingType: ASAAS_BILLING_TYPES.PIX,
        tier: PRO,
        billingCycle: YEARLY,
        isUpgrade: false,
      });

      await expect(descriptionOf(OWN_TERMS_PAYMENT_ID)).resolves.toBe(PRO_YEARLY_DESCRIPTION);
    });

    it('should fall back to the tier and cycle of the plan for a row stored without a tier', async () => {
      seedPlan(paidPlanRow(PLATINUM));
      world.insert('platformSubscriptionPayment', {
        subscriptionId: storedSubscription().id,
        asaasPaymentId: LEGACY_PAYMENT_ID,
        amount: LIST_PRICES.PLATINUM.monthly,
        status: CONFIRMED,
        dueDate: PERIOD_START,
        paidAt: PERIOD_START,
        billingType: ASAAS_BILLING_TYPES.PIX,
        tier: null,
        billingCycle: null,
        isUpgrade: false,
      });

      await expect(descriptionOf(LEGACY_PAYMENT_ID)).resolves.toBe(PLATINUM_MONTHLY_DESCRIPTION);
    });

    it('should keep describing a refunded BETA-early charge by its tier after the plan forgot the subscription', async () => {
      vi.setSystemTime(PAID_EARLY_AT);
      seedPlan(betaRowWithOpenCheckout());
      await deliver(PAYMENT_CREATED, firstChargeOf(trainerId, { status: PENDING }));
      await deliver(PAYMENT_CONFIRMED, firstChargeOf(trainerId));
      vi.setSystemTime(new Date(PAID_EARLY_AT.getTime() + DAY_MS));
      await deliver(PAYMENT_REFUNDED, firstChargeOf(trainerId, { status: REFUNDED }));

      expect(storedSubscription()).toMatchObject({ tier: BETA, asaasSubscriptionId: null, billingCycle: null, pendingTier: null });
      expect(storedPayment(EARLY_PAYMENT_ID)).toMatchObject({ status: REFUNDED });
      await expect(descriptionOf(EARLY_PAYMENT_ID)).resolves.toBe(PRO_MONTHLY_DESCRIPTION);
    });
  });
});
