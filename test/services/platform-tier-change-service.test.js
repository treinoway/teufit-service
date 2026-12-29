import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { upgradeToUndo } from '../../src/services/platform-tier-change-service.js';
import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { createBillingCheckout } from '../../src/services/platform-checkout-service.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, NO_UPGRADE_TO_UNDO, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, LIST_PRICES, FOUNDER_PRICES, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  amountOf,
  createStripeFake,
  restoreStripeConfig,
  seedStripePaidTrainer,
  stripeCharge,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const { CONFIRMED } = ASAAS_PAYMENT_STATUSES;
const PERIOD_START = new Date('2026-12-05T15:00:00.000Z');
const PERIOD_END = new Date('2027-01-05T15:00:00.000Z');
const NEXT_PERIOD_END = new Date('2027-02-05T15:00:00.000Z');
const NOW = new Date(PERIOD_START.getTime() + 3 * DAY_MS);
const UPGRADE_INVOICE_ID = 'in_memory_upgrade';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_memory_upgrade';
const UPGRADE_CHARGE_ID = 'ch_memory_upgrade';
const RENEWAL_INVOICE_ID = 'in_memory_renewal';
const STORED_STARTER_PRICE = 17.9;

describe('platform-tier-change-service upgradeToUndo', () => {
  it('should remember the tier and the price as stored, not recomputed, on the first paid upgrade of the period', () => {
    const row = { tier: STARTER, billingCycle: MONTHLY, priceAmount: STORED_STARTER_PRICE, founderPricing: false, upgradedFromTier: null };

    expect(upgradeToUndo(row, UPGRADE_INVOICE_ID)).toEqual({ upgradedFromTier: STARTER, upgradedFromPrice: STORED_STARTER_PRICE, upgradePaymentIds: [UPGRADE_INVOICE_ID] });
  });

  it.each([
    ['the list price', false, LIST_PRICES.PRO.yearly],
    ['the founder price', true, FOUNDER_PRICES.PRO.yearly],
  ])('should fall back to %s of the tier and cycle for a row stored without a price', (_label, founderPricing, expected) => {
    const row = { tier: PRO, billingCycle: YEARLY, priceAmount: null, founderPricing, upgradedFromTier: null };

    expect(upgradeToUndo(row, UPGRADE_INVOICE_ID).upgradedFromPrice).toBe(expected);
  });

  it('should only add the newest charge on a second paid upgrade of the period, keeping where the period started', () => {
    const row = { tier: PRO, priceAmount: amountOf(PRO), upgradedFromTier: STARTER, upgradedFromPrice: STORED_STARTER_PRICE };

    expect(upgradeToUndo(row, 'in_second_upgrade')).toEqual({ upgradePaymentIds: { push: 'in_second_upgrade' } });
  });
});

describe('when the remembered upgrade is forgotten (platform-tier-change-service, stripe-webhook-service, admin-trainer-service)', () => {
  let world;
  let stripe;
  let logger;
  let paid;

  const storedSubscription = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const deliver = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler: createBillingEmailHandler(), logger });
  const refundUpgradeCharge = () => {
    stripe.state.charges.set(UPGRADE_CHARGE_ID, stripeCharge({ id: UPGRADE_CHARGE_ID, paymentIntent: UPGRADE_PAYMENT_INTENT_ID, amount: 4000, amountRefunded: 4000, refunded: true }));
    return deliver(stripeEvent(STRIPE_EVENT_TYPES.CHARGE_REFUNDED, stripe.state.charges.get(UPGRADE_CHARGE_ID)));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    useStripeConfig();
    enableBilling();
    world = createBillingWorld();
    stripe = createStripeFake();
    logger = createLogger();
    paid = seedStripePaidTrainer(world, stripe, {
      tier: PRO,
      periodStart: PERIOD_START,
      periodEnd: PERIOD_END,
      subscription: { upgradedFromTier: STARTER, upgradedFromPrice: amountOf(STARTER), upgradePaymentIds: [UPGRADE_INVOICE_ID] },
    });
    world.insert('platformSubscriptionPayment', {
      id: 'payment-memory-upgrade',
      subscriptionId: paid.subscriptionRowId,
      stripeInvoiceId: UPGRADE_INVOICE_ID,
      stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID,
      amount: 40,
      billingType: 'CREDIT_CARD',
      status: CONFIRMED,
      dueDate: NOW,
      paidAt: NOW,
      tier: PRO,
      billingCycle: null,
      isUpgrade: true,
      createdAt: NOW,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
    restoreStripeConfig();
  });

  it('should undo the upgrade on a refund of its charge while the memory is kept (setup check)', async () => {
    await refundUpgradeCharge();

    expect(storedSubscription()).toMatchObject({ tier: STARTER, ...NO_UPGRADE_TO_UNDO });
  });

  describe('a paid renewal of the subscription (a new period at the upgraded price)', () => {
    beforeEach(async () => {
      stripe.state.subscriptions.set(
        paid.stripeSubscriptionId,
        stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END, trainerId: paid.trainerId }),
      );
      const renewal = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: PRO,
        amount: Math.round(amountOf(PRO) * 100),
        paymentIntent: 'pi_memory_renewal',
        periodStart: PERIOD_END,
        periodEnd: NEXT_PERIOD_END,
        paidAt: PERIOD_END,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, renewal);
      vi.setSystemTime(new Date(PERIOD_END.getTime() + 60 * 1000));
      await deliver(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, renewal));
    });

    it('should forget the upgrade', () => {
      expect(storedSubscription()).toMatchObject({ tier: PRO, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep the upgraded tier when the old upgrade charge is refunded afterwards', async () => {
      await refundUpgradeCharge();

      expect(storedSubscription()).toMatchObject({ tier: PRO, stripeSubscriptionId: paid.stripeSubscriptionId });
    });
  });

  describe('an admin tier grant', () => {
    it.each([DIAMOND, STARTER, FREE])('should forget the upgrade when the admin grants %s', async (tier) => {
      await setTrainerTier(world.prisma, { trainerId: paid.trainerId, tier });

      expect(storedSubscription()).toMatchObject({ tier, ...NO_UPGRADE_TO_UNDO });
    });

    it('should keep the granted tier and the subscription when the upgrade charge is refunded afterwards (an upgrade charge never ends the plan)', async () => {
      await setTrainerTier(world.prisma, { trainerId: paid.trainerId, tier: DIAMOND });

      await refundUpgradeCharge();

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, stripeSubscriptionId: paid.stripeSubscriptionId });
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
      expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    });
  });

  describe('a new checkout on a row that still carries the columns of an old upgrade', () => {
    it('should forget the upgrade once the checkout is linked to the row', async () => {
      await world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: { tier: FREE, stripeSubscriptionId: null } });

      await createBillingCheckout(world.prisma, stripe, { trainerId: paid.trainerId, tier: PRO, billingCycle: MONTHLY });

      expect(storedSubscription()).toMatchObject({ tier: FREE, ...NO_UPGRADE_TO_UNDO });
    });
  });
});
