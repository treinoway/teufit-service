import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import { listPlatformPayments } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { createBillingEmailHandler, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  STRIPE_EVENT_TYPES,
  amountOf,
  createStripeFake,
  hostedInvoiceUrlOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { PRO } = PLATFORM_PLAN_TIERS;
const { MONTHLY } = ASAAS_CYCLES;
const { CONFIRMED, OVERDUE } = ASAAS_PAYMENT_STATUSES;
const { CREDIT_CARD } = ASAAS_BILLING_TYPES;
const PAYMENT_MODEL = 'platformSubscriptionPayment';
const NOW = new Date('2027-03-10T15:00:00.000Z');
const PERIOD_START = new Date('2027-02-10T15:00:00.000Z');
const NEXT_PERIOD_END = new Date('2027-04-10T15:00:00.000Z');
const RENEWAL_INVOICE_ID = 'in_invoice_url_renewal';
const RENEWAL_PAYMENT_INTENT_ID = 'pi_invoice_url_renewal';
const OLDER_INVOICE_ID = 'in_invoice_url_older';
const RENEWAL_DUE_DATE = '2027-03-10';
const OLDER_DUE_DATE = '2027-02-10';
const PAYMENT_KEYS = ['amount', 'billingType', 'description', 'dueDate', 'id', 'invoiceUrl', 'paidAt', 'status'];
const SCHEMA_PATH = new URL('../../prisma/schema.prisma', import.meta.url);

// Extracts the body of one model from the Prisma schema source.
function prismaModelBlock(modelName) {
  const source = readFileSync(SCHEMA_PATH, 'utf8');
  const match = source.match(new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`));
  return match ? match[0] : '';
}

describe('PlatformSubscriptionPayment model', () => {
  it('should declare a nullable invoiceUrl column mapped to invoice_url', () => {
    expect(prismaModelBlock('PlatformSubscriptionPayment')).toMatch(/invoiceUrl\s+String\?\s+@map\("invoice_url"\)/);
  });
});

describe('platform billing invoice URL of a charge (stripe-webhook-service, platform-plan-service listPlatformPayments)', () => {
  let world;
  let stripe;
  let paid;

  const deliver = (event) => handleStripeEvent(world.prisma, event, { stripe, emailHandler: createBillingEmailHandler(), logger: createLogger() });
  const failedRenewal = () =>
    stripeInvoice({
      id: RENEWAL_INVOICE_ID,
      subscription: paid.stripeSubscriptionId,
      customer: paid.customerId,
      tier: PRO,
      amount: Math.round(amountOf(PRO, MONTHLY) * 100),
      status: 'open',
      periodStart: NOW,
      periodEnd: NEXT_PERIOD_END,
    });
  const failRenewal = async () => {
    const invoice = failedRenewal();
    stripe.state.invoices.set(RENEWAL_INVOICE_ID, invoice);
    stripe.state.subscriptions.get(paid.stripeSubscriptionId).status = 'past_due';
    await deliver(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAYMENT_FAILED, invoice));
  };
  const payRenewal = async () => {
    const invoice = {
      ...failedRenewal(),
      status: 'paid',
      amount_paid: Math.round(amountOf(PRO, MONTHLY) * 100),
      amount_remaining: 0,
      status_transitions: { paid_at: Math.floor(NOW.getTime() / 1000) },
      payments: { object: 'list', data: [{ object: 'invoice_payment', status: 'paid', payment: { type: 'payment_intent', payment_intent: RENEWAL_PAYMENT_INTENT_ID } }] },
    };
    stripe.state.invoices.set(RENEWAL_INVOICE_ID, invoice);
    stripe.state.subscriptions.set(
      paid.stripeSubscriptionId,
      stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: NOW, periodEnd: NEXT_PERIOD_END, trainerId: paid.trainerId }),
    );
    await deliver(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));
  };
  const renewalRows = () => world.rows(PAYMENT_MODEL, { stripeInvoiceId: RENEWAL_INVOICE_ID });
  const seedPaymentRow = (data) =>
    world.insert(PAYMENT_MODEL, {
      subscriptionId: paid.subscriptionRowId,
      amount: amountOf(PRO, MONTHLY),
      billingType: CREDIT_CARD,
      status: CONFIRMED,
      ...data,
    });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    useStripeConfig();
    enableBilling();
    world = createBillingWorld();
    stripe = createStripeFake();
    paid = seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: NOW, paidAt: PERIOD_START });
    return world.prisma.platformSubscriptionPayment.deleteMany({ where: { subscriptionId: paid.subscriptionRowId } });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
    restoreStripeConfig();
  });

  describe('listPlatformPayments', () => {
    it('should return the stored invoice URL of each charge and null for a charge without one', async () => {
      seedPaymentRow({ stripeInvoiceId: RENEWAL_INVOICE_ID, status: OVERDUE, dueDate: new Date(`${RENEWAL_DUE_DATE}T00:00:00.000Z`), invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID) });
      seedPaymentRow({ stripeInvoiceId: OLDER_INVOICE_ID, dueDate: new Date(`${OLDER_DUE_DATE}T00:00:00.000Z`), paidAt: new Date(`${OLDER_DUE_DATE}T10:00:00.000Z`), invoiceUrl: null });

      const { payments } = await listPlatformPayments(world.prisma, paid.trainerId);

      expect(payments.map((payment) => [payment.dueDate, payment.invoiceUrl])).toEqual([
        [RENEWAL_DUE_DATE, hostedInvoiceUrlOf(RENEWAL_INVOICE_ID)],
        [OLDER_DUE_DATE, null],
      ]);
    });

    it('should keep the fields of the payments contract unchanged', async () => {
      seedPaymentRow({ stripeInvoiceId: RENEWAL_INVOICE_ID, dueDate: NOW, invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID) });

      const { payments } = await listPlatformPayments(world.prisma, paid.trainerId);

      expect(Object.keys(payments[0]).sort()).toEqual(PAYMENT_KEYS);
    });
  });

  describe('a renewal whose card payment failed', () => {
    it('should give the PAST_DUE trainer the hosted invoice page to pay the overdue charge', async () => {
      await failRenewal();

      const { payments } = await listPlatformPayments(world.prisma, paid.trainerId);

      expect(world.row('platformSubscription', { trainerId: paid.trainerId }).status).toBe(PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE);
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        status: OVERDUE,
        amount: amountOf(PRO, MONTHLY),
        billingType: CREDIT_CARD,
        paidAt: null,
        invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID),
      });
    });

    it('should keep a single OVERDUE row when Stripe retries and fails again', async () => {
      await failRenewal();
      await failRenewal();

      expect(renewalRows()).toHaveLength(1);
    });

    it('should list the same charge as CONFIRMED with its invoice page once the overdue invoice is paid', async () => {
      await failRenewal();

      await payRenewal();

      const { payments } = await listPlatformPayments(world.prisma, paid.trainerId);
      expect(renewalRows()).toHaveLength(1);
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({ status: CONFIRMED, paidAt: NOW.toISOString(), invoiceUrl: hostedInvoiceUrlOf(RENEWAL_INVOICE_ID) });
    });
  });
});
