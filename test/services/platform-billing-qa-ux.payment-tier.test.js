import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { listPlatformPayments } from '../../src/services/platform-plan-service.js';
import { ASAAS_BILLING_TYPES, ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, LIST_PRICES, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';

const { PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
const NOW = new Date('2027-01-20T15:00:00.000Z');
const PERIOD_START = new Date('2027-01-05T15:00:00.000Z');
const PRO_MONTHLY_DESCRIPTION = 'Teufit PRO — Mensal';
const PRO_YEARLY_DESCRIPTION = 'Teufit PRO — Anual';
const DIAMOND_MONTHLY_DESCRIPTION = 'Teufit DIAMOND — Mensal';
const DIAMOND_UPGRADE_DESCRIPTION = 'Teufit DIAMOND — Mudança de plano';

describe('payment rows are described by their own tier, cycle and upgrade flag (platform-plan-service listPlatformPayments)', () => {
  let world;
  let trainerId;
  let subscriptionRowId;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
    subscriptionRowId = world.row('platformSubscription', { trainerId }).id;
  };
  const seedPayment = (id, data) =>
    world.insert('platformSubscriptionPayment', {
      id,
      subscriptionId: subscriptionRowId,
      stripeInvoiceId: `in_${id}`,
      amount: LIST_PRICES.PRO.monthly,
      status: CONFIRMED,
      dueDate: PERIOD_START,
      paidAt: PERIOD_START,
      billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
      isUpgrade: false,
      ...data,
    });
  const descriptionOf = async (id) => {
    const { payments } = await listPlatformPayments(world.prisma, trainerId);
    return payments.find((payment) => payment.id === id)?.description;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should keep describing the PRO charge as PRO after the plan was upgraded to DIAMOND', async () => {
    seedPlan({ tier: DIAMOND, billingCycle: MONTHLY, stripeSubscriptionId: 'sub_qa_ux' });
    seedPayment('payment-period', { tier: PRO, billingCycle: MONTHLY });

    await expect(descriptionOf('payment-period')).resolves.toBe(PRO_MONTHLY_DESCRIPTION);
  });

  it('should describe the upgrade charge as a plan change to its target tier', async () => {
    seedPlan({ tier: DIAMOND, billingCycle: MONTHLY, stripeSubscriptionId: 'sub_qa_ux' });
    seedPayment('payment-upgrade', { tier: DIAMOND, billingCycle: null, isUpgrade: true, amount: 40 });

    await expect(descriptionOf('payment-upgrade')).resolves.toBe(DIAMOND_UPGRADE_DESCRIPTION);
  });

  it('should describe a charge by its own tier and cycle, not by the plan the row has today', async () => {
    seedPlan({ tier: DIAMOND, billingCycle: MONTHLY, stripeSubscriptionId: 'sub_qa_ux' });
    seedPayment('payment-own-terms', { tier: PRO, billingCycle: YEARLY, amount: LIST_PRICES.PRO.yearly });

    await expect(descriptionOf('payment-own-terms')).resolves.toBe(PRO_YEARLY_DESCRIPTION);
  });

  it('should fall back to the tier and cycle of the plan for a row stored without a tier', async () => {
    seedPlan({ tier: DIAMOND, billingCycle: MONTHLY, stripeSubscriptionId: 'sub_qa_ux' });
    seedPayment('payment-legacy', { tier: null, billingCycle: null, amount: LIST_PRICES.DIAMOND.monthly });

    await expect(descriptionOf('payment-legacy')).resolves.toBe(DIAMOND_MONTHLY_DESCRIPTION);
  });

  it('should keep describing a refunded BETA-early charge by its tier after the plan forgot the subscription', async () => {
    seedPlan({ tier: BETA, billingCycle: null, stripeSubscriptionId: null, pendingTier: null });
    seedPayment('payment-beta-early', { tier: PRO, billingCycle: MONTHLY, status: REFUNDED });

    await expect(descriptionOf('payment-beta-early')).resolves.toBe(PRO_MONTHLY_DESCRIPTION);
  });
});
