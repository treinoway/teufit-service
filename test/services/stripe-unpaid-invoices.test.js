import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, DAY_MS, createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  amountOf,
  createStripeFake,
  hostedInvoiceUrlOf,
  seedStripePaidTrainer,
  stripeApiError,
  stripeEvent,
  stripeInvoice,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PENDING, OVERDUE, CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;
// Pinned as literals: the stored status and the log event name are the contract under test.
const FAILED = 'FAILED';
const INVOICE_NOT_VOIDED = 'platform_billing.invoice_not_voided';
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 45 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() - 14 * DAY_MS);
const RENEWAL_INVOICE_ID = 'in_renewal_unpaid';
const SECOND_INVOICE_ID = 'in_second_unpaid';
const OTHER_SUBSCRIPTION_ID = 'sub_teufit_other';
const CENTS_PER_UNIT = 100;
const PAST_DUE_ROW = Object.freeze({ status: PAST_DUE, pastDueSince: PERIOD_END });
const UNLINKED_ROW = Object.freeze({ tier: FREE, stripeSubscriptionId: null, billingCycle: null, priceAmount: null, currentPeriodStart: null, currentPeriodEnd: null });

describe('customer.subscription.deleted with unpaid invoices', () => {
  let world;
  let stripe;
  let emailHandler;
  let logger;
  let paid;

  const handle = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler, logger });
  const storedRow = () => world.row('platformSubscription', { trainerId: paid.trainerId });
  const storedCharge = (stripeInvoiceId = RENEWAL_INVOICE_ID) => world.row('platformSubscriptionPayment', { stripeInvoiceId });
  const voidedIds = () => stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId);

  const seedPaid = ({ subscription = PAST_DUE_ROW, stripeStatus = 'canceled' } = {}) => {
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, subscription });
    stripe.state.subscriptions.get(paid.stripeSubscriptionId).status = stripeStatus;
  };

  const seedOpenInvoice = (id = RENEWAL_INVOICE_ID, subscription = paid.stripeSubscriptionId) => {
    const amount = Math.round(amountOf(PRO) * CENTS_PER_UNIT);
    stripe.state.invoices.set(id, stripeInvoice({ id, subscription, customer: paid.customerId, tier: PRO, amount, status: 'open', periodStart: PERIOD_END, periodEnd: NOW }));
  };

  const seedCharge = (stripeInvoiceId = RENEWAL_INVOICE_ID, status = OVERDUE) =>
    world.insert('platformSubscriptionPayment', {
      subscriptionId: paid.subscriptionRowId,
      stripeInvoiceId,
      amount: amountOf(PRO),
      billingType: 'CREDIT_CARD',
      status,
      dueDate: PERIOD_END,
      invoiceUrl: hostedInvoiceUrlOf(stripeInvoiceId),
      tier: PRO,
      billingCycle: 'MONTHLY',
      isUpgrade: false,
    });

  const seedUnpaidRenewal = (id = RENEWAL_INVOICE_ID) => {
    seedOpenInvoice(id);
    seedCharge(id);
  };

  const deletedEvent = () => stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED, structuredClone(stripe.state.subscriptions.get(paid.stripeSubscriptionId)));

  const expectPlanEnded = () => {
    expect(world.rows('stripeWebhookEvent')).toHaveLength(1);
    expect(storedRow()).toMatchObject({ tier: FREE, status: ACTIVE, pastDueSince: null, stripeSubscriptionId: null });
    expect(emailHandler.sendPlatformPlanDowngradedEmail).toHaveBeenCalledOnce();
  };

  const expectNotVoidedLog = (context) => {
    expect(logger.error).toHaveBeenCalledOnce();
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ event: INVOICE_NOT_VOIDED, stripeSubscriptionId: paid.stripeSubscriptionId, ...context }), expect.any(String));
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    stripe = createStripeFake();
    emailHandler = createBillingEmailHandler();
    logger = createLogger();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('a past-due plan Stripe gave up on (criterion 1)', () => {
    beforeEach(() => {
      seedPaid();
      seedUnpaidRenewal();
    });

    it('should void the open invoice at Stripe', async () => {
      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(stripe.state.invoices.get(RENEWAL_INVOICE_ID).status).toBe('void');
    });

    it('should ask Stripe only for the open invoices of the deleted subscription', async () => {
      await handle(deletedEvent());

      expect(stripe.invoices.list).toHaveBeenCalledOnce();
      expect(stripe.invoices.list).toHaveBeenCalledWith({ subscription: paid.stripeSubscriptionId, status: 'open', limit: 100 });
    });

    it.each([PENDING, OVERDUE])('should turn the stored %s charge FAILED with no payment link', async (status) => {
      await world.prisma.platformSubscriptionPayment.update({ where: { stripeInvoiceId: RENEWAL_INVOICE_ID }, data: { status } });

      await handle(deletedEvent());

      expect(storedCharge()).toMatchObject({ status: FAILED, invoiceUrl: null, paidAt: null });
    });

    it('should move the plan to FREE and send the downgrade email once', async () => {
      await handle(deletedEvent());

      expectPlanEnded();
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('should void after the event is recorded and before the downgrade email', async () => {
      const steps = [];
      const baseVoid = stripe.invoices.voidInvoice.getMockImplementation();
      stripe.invoices.voidInvoice.mockImplementation(async (id) => {
        steps.push({ step: 'void', recordedEvents: world.rows('stripeWebhookEvent').length, tier: storedRow().tier });
        return baseVoid(id);
      });
      emailHandler.sendPlatformPlanDowngradedEmail.mockImplementation(async () => {
        steps.push({ step: 'email', chargeStatus: storedCharge().status });
      });

      await handle(deletedEvent());

      expect(steps).toEqual([
        { step: 'void', recordedEvents: 1, tier: FREE },
        { step: 'email', chargeStatus: FAILED },
      ]);
    });

    it('should leave the open invoice of another subscription alone', async () => {
      seedOpenInvoice(SECOND_INVOICE_ID, OTHER_SUBSCRIPTION_ID);

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(stripe.state.invoices.get(SECOND_INVOICE_ID).status).toBe('open');
    });
  });

  describe('an open invoice with no stored charge', () => {
    it('should void it without creating a charge or logging an error', async () => {
      seedPaid();
      seedOpenInvoice();

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(storedCharge()).toBeNull();
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe('charges already paid (criterion 2)', () => {
    it('should void nothing and keep the paid charge when no invoice is open', async () => {
      seedPaid();
      const before = storedCharge(paid.firstInvoiceId);

      await handle(deletedEvent());

      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      expect(storedCharge(paid.firstInvoiceId)).toEqual(before);
      expect(before.status).toBe(CONFIRMED);
    });

    it('should keep the paid charge of an earlier period while the unpaid one is voided', async () => {
      seedPaid();
      seedUnpaidRenewal();
      const before = storedCharge(paid.firstInvoiceId);

      await handle(deletedEvent());

      expect(storedCharge().status).toBe(FAILED);
      expect(storedCharge(paid.firstInvoiceId)).toEqual(before);
    });

    it.each([CONFIRMED, REFUNDED])('should not overwrite a stored %s charge whose invoice was voided', async (status) => {
      seedPaid();
      seedOpenInvoice();
      seedCharge(RENEWAL_INVOICE_ID, status);

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(storedCharge()).toMatchObject({ status, invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID) });
    });
  });

  describe('a subscription that ends with no downgrade (criterion 3)', () => {
    it('should still void the invoice and update its charge when no row holds the subscription', async () => {
      seedPaid({ subscription: UNLINKED_ROW });
      seedUnpaidRenewal();

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(storedCharge()).toMatchObject({ status: FAILED, invoiceUrl: null });
      expect(world.rows('stripeWebhookEvent')).toHaveLength(1);
      expect(emailHandler.sendPlatformPlanDowngradedEmail).not.toHaveBeenCalled();
    });

    it('should still void the invoice when the row stays on BETA while the beta runs', async () => {
      seedPaid({ subscription: { tier: BETA } });
      seedUnpaidRenewal();

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
      expect(storedCharge()).toMatchObject({ status: FAILED, invoiceUrl: null });
      expect(storedRow()).toMatchObject({ tier: BETA, stripeSubscriptionId: null });
    });
  });

  describe('a failure to void (criterion 4)', () => {
    beforeEach(() => {
      seedPaid();
      seedUnpaidRenewal();
    });

    it('should end the plan, keep the stored charge and log the invoice when Stripe refuses the void', async () => {
      const before = storedCharge();
      stripe.invoices.voidInvoice.mockRejectedValue(stripeApiError());

      await expect(handle(deletedEvent())).resolves.toEqual({ handled: true });

      expectPlanEnded();
      expect(storedCharge()).toEqual(before);
      expectNotVoidedLog({ invoiceId: RENEWAL_INVOICE_ID });
    });

    it('should end the plan, keep the stored charge and log the subscription when the list fails', async () => {
      const before = storedCharge();
      stripe.invoices.list.mockRejectedValue(stripeApiError());

      await expect(handle(deletedEvent())).resolves.toEqual({ handled: true });

      expectPlanEnded();
      expect(storedCharge()).toEqual(before);
      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      expectNotVoidedLog({});
    });
  });

  describe('two open invoices (criterion 5)', () => {
    beforeEach(() => {
      seedPaid();
      seedUnpaidRenewal();
      seedUnpaidRenewal(SECOND_INVOICE_ID);
    });

    it('should still void the second invoice when Stripe refuses the first', async () => {
      stripe.invoices.voidInvoice.mockRejectedValueOnce(stripeApiError());

      await handle(deletedEvent());

      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID, SECOND_INVOICE_ID]);
      expect(storedCharge()).toMatchObject({ status: OVERDUE, invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID) });
      expect(storedCharge(SECOND_INVOICE_ID)).toMatchObject({ status: FAILED, invoiceUrl: null });
      expectNotVoidedLog({ invoiceId: RENEWAL_INVOICE_ID });
    });

    it('should log and go on to the second invoice when the stored charge of the first cannot be updated', async () => {
      const payments = world.prisma.platformSubscriptionPayment;
      const baseUpdateMany = payments.updateMany;
      vi.spyOn(payments, 'updateMany').mockImplementation(async (args) => {
        if (args.where?.stripeInvoiceId === RENEWAL_INVOICE_ID) throw new Error('database unavailable');
        return baseUpdateMany(args);
      });

      await handle(deletedEvent());

      expectPlanEnded();
      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID, SECOND_INVOICE_ID]);
      expect(storedCharge(SECOND_INVOICE_ID)).toMatchObject({ status: FAILED, invoiceUrl: null });
      expectNotVoidedLog({ invoiceId: RENEWAL_INVOICE_ID });
    });
  });

  describe('a subscription Stripe does not hold as canceled (criterion 6)', () => {
    it.each(['active', 'past_due'])('should void nothing when it is %s', async (stripeStatus) => {
      seedPaid({ stripeStatus });
      seedUnpaidRenewal();
      const before = storedCharge();

      await handle(deletedEvent());

      expect(stripe.invoices.voidInvoice).not.toHaveBeenCalled();
      expect(storedCharge()).toEqual(before);
      expect(storedRow()).toMatchObject({ tier: PRO, status: PAST_DUE });
    });
  });

  describe('a replayed event (criterion 7)', () => {
    it('should neither list nor void again', async () => {
      seedPaid();
      seedUnpaidRenewal();
      const event = deletedEvent();

      await handle(event);
      await expect(handle(event)).resolves.toEqual({ handled: false });

      expect(stripe.invoices.list).toHaveBeenCalledOnce();
      expect(voidedIds()).toEqual([RENEWAL_INVOICE_ID]);
    });
  });
});
