import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { listPlatformPayments } from '../../src/services/platform-plan-service.js';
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
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { PRO } = PLATFORM_PLAN_TIERS;
const { PENDING, CONFIRMED, OVERDUE } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_CREATED, PAYMENT_CONFIRMED, PAYMENT_RECEIVED, PAYMENT_OVERDUE, PAYMENT_REFUNDED } = ASAAS_WEBHOOK_EVENTS;
const { PIX, CREDIT_CARD } = ASAAS_BILLING_TYPES;
const PAYMENT_MODEL = 'platformSubscriptionPayment';
const NOW = new Date('2027-03-15T15:00:00.000Z');
const PERIOD_START = new Date('2027-02-10T00:00:00.000Z');
const PERIOD_END = new Date('2027-03-10T00:00:00.000Z');
const ASAAS_SUBSCRIPTION_ID = 'sub_invoice_url_1';
const UNKNOWN_ASAAS_SUBSCRIPTION_ID = 'sub_invoice_url_unknown';
const PAYMENT_ID = 'pay_invoice_url_1';
const OLDER_PAYMENT_ID = 'pay_invoice_url_0';
const DUE_DATE = '2027-03-10';
const OLDER_DUE_DATE = '2027-02-10';
const INVOICE_URL = 'https://sandbox.asaas.com/i/pay_invoice_url_1';
const REISSUED_INVOICE_URL = 'https://sandbox.asaas.com/i/pay_invoice_url_1_reissued';
const PAID_EVENTS = [PAYMENT_CONFIRMED, PAYMENT_RECEIVED];
const UPDATING_EVENTS = [PAYMENT_OVERDUE, PAYMENT_CONFIRMED, PAYMENT_RECEIVED];
const PAYLOADS_WITHOUT_URL = [
  ['no invoiceUrl field', {}],
  ['a null invoiceUrl', { invoiceUrl: null }],
];
const PAYMENT_KEYS = ['amount', 'billingType', 'description', 'dueDate', 'id', 'invoiceUrl', 'paidAt', 'status'];
const SCHEMA_PATH = new URL('../../prisma/schema.prisma', import.meta.url);

// Formats an instant as the YYYY-MM-DD day it falls on in UTC.
function utcDay(date) {
  return new Date(date).toISOString().slice(0, 10);
}

// Extracts the body of one model from the Prisma schema source.
function prismaModelBlock(modelName) {
  const source = readFileSync(SCHEMA_PATH, 'utf8');
  const match = source.match(new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`));
  return match ? match[0] : '';
}

describe('platform billing invoice URL of a charge (asaas-webhook-service, platform-plan-service)', () => {
  let world;
  let trainerId;
  let subscriptionId;
  let logger;

  const seedPaidPlan = (subscription = {}) => {
    ({ trainerId } = seedTrainer(world, {
      subscription: {
        tier: PRO,
        status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: ASAAS_CYCLES.MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        currentPeriodStart: PERIOD_START,
        currentPeriodEnd: PERIOD_END,
        ...subscription,
      },
    }));
    subscriptionId = world.row('platformSubscription', { trainerId }).id;
  };

  const seedPaymentRow = (data = {}) =>
    world.insert(PAYMENT_MODEL, {
      subscriptionId,
      asaasPaymentId: PAYMENT_ID,
      amount: LIST_PRICES.PRO.monthly,
      billingType: PIX,
      status: PENDING,
      dueDate: new Date(`${DUE_DATE}T00:00:00.000Z`),
      ...data,
    });

  const paymentPayload = (overrides = {}) => ({
    id: PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    value: LIST_PRICES.PRO.monthly,
    dueDate: DUE_DATE,
    billingType: PIX,
    externalReference: `tier:${PRO}:trainer:${trainerId}`,
    invoiceUrl: INVOICE_URL,
    ...overrides,
  });

  const deliver = (event, overrides) => handleWebhookEvent(world.prisma, { event, payment: paymentPayload(overrides) }, logger);

  const storedPayment = () => world.row(PAYMENT_MODEL, { asaasPaymentId: PAYMENT_ID });

  const storedPayments = () => world.rows(PAYMENT_MODEL, { asaasPaymentId: PAYMENT_ID });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    logger = createLogger();
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('PlatformSubscriptionPayment model', () => {
    it('should declare a nullable invoiceUrl column mapped to invoice_url', () => {
      expect(prismaModelBlock('PlatformSubscriptionPayment')).toMatch(/\n\s*invoiceUrl\s+String\?\s+@map\("invoice_url"\)/);
    });
  });

  describe('webhook stores the invoice URL of the payment payload', () => {
    beforeEach(() => {
      seedPaidPlan();
    });

    it('should store the invoice URL on the row PAYMENT_CREATED creates', async () => {
      await deliver(PAYMENT_CREATED);

      expect(storedPayment().invoiceUrl).toBe(INVOICE_URL);
    });

    it('should store the invoice URL on the row PAYMENT_OVERDUE creates when no row exists yet', async () => {
      await deliver(PAYMENT_OVERDUE);

      expect(storedPayment()).toMatchObject({ status: OVERDUE, invoiceUrl: INVOICE_URL });
    });

    it.each(PAID_EVENTS)('should store the invoice URL on the row %s creates when no row exists yet', async (event) => {
      await deliver(event);

      expect(storedPayment()).toMatchObject({ status: CONFIRMED, invoiceUrl: INVOICE_URL });
    });

    it.each(UPDATING_EVENTS)('should fill in the invoice URL when %s updates a row stored without one', async (event) => {
      seedPaymentRow();

      await deliver(event);

      expect(storedPayment().invoiceUrl).toBe(INVOICE_URL);
    });

    it('should replace the stored invoice URL when PAYMENT_OVERDUE carries a different one', async () => {
      seedPaymentRow({ invoiceUrl: INVOICE_URL });

      await deliver(PAYMENT_OVERDUE, { invoiceUrl: REISSUED_INVOICE_URL });

      expect(storedPayment().invoiceUrl).toBe(REISSUED_INVOICE_URL);
    });

    describe.each(PAYLOADS_WITHOUT_URL)('payload with %s', (_label, withoutUrl) => {
      it.each(UPDATING_EVENTS)('should keep the stored invoice URL on %s', async (event) => {
        seedPaymentRow({ invoiceUrl: INVOICE_URL });

        await deliver(event, { invoiceUrl: undefined, ...withoutUrl });

        expect(storedPayment().invoiceUrl).toBe(INVOICE_URL);
      });
    });

    it('should keep the stored invoice URL when the payment is refunded', async () => {
      seedPaymentRow({ status: CONFIRMED, paidAt: NOW, invoiceUrl: INVOICE_URL });

      await deliver(PAYMENT_REFUNDED, { invoiceUrl: undefined });

      expect(storedPayment()).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.REFUNDED, invoiceUrl: INVOICE_URL });
    });
  });

  describe('an unpaid charge is one row keyed by the Asaas payment id', () => {
    beforeEach(() => {
      seedPaidPlan();
    });

    it('should record PAYMENT_CREATED as a PENDING row with amount, billing type and due date', async () => {
      await deliver(PAYMENT_CREATED, { billingType: CREDIT_CARD });

      const row = storedPayment();
      expect(row).toMatchObject({ subscriptionId, status: PENDING, billingType: CREDIT_CARD });
      expect(Number(row.amount)).toBe(LIST_PRICES.PRO.monthly);
      expect(utcDay(row.dueDate)).toBe(DUE_DATE);
    });

    it('should record PAYMENT_OVERDUE as an OVERDUE row with amount, billing type and due date when PAYMENT_CREATED never arrived', async () => {
      await deliver(PAYMENT_OVERDUE, { billingType: CREDIT_CARD });

      const row = storedPayment();
      expect(row).toMatchObject({ subscriptionId, status: OVERDUE, billingType: CREDIT_CARD });
      expect(Number(row.amount)).toBe(LIST_PRICES.PRO.monthly);
      expect(utcDay(row.dueDate)).toBe(DUE_DATE);
    });

    it.each([PAYMENT_CREATED, PAYMENT_OVERDUE])('should keep a single row when %s is delivered twice', async (event) => {
      await deliver(event);
      await deliver(event);

      expect(storedPayments()).toHaveLength(1);
    });

    it('should turn the PENDING row into OVERDUE and keep its invoice URL when the overdue payload has none', async () => {
      await deliver(PAYMENT_CREATED);
      await deliver(PAYMENT_OVERDUE, { invoiceUrl: undefined });

      expect(storedPayments()).toHaveLength(1);
      expect(storedPayment()).toMatchObject({ status: OVERDUE, invoiceUrl: INVOICE_URL });
    });

    it.each(PAID_EVENTS)('should confirm the same row on %s after it was created and went overdue', async (event) => {
      await deliver(PAYMENT_CREATED);
      await deliver(PAYMENT_OVERDUE);
      await deliver(event, { invoiceUrl: undefined });

      expect(storedPayments()).toHaveLength(1);
      expect(storedPayment()).toMatchObject({ status: CONFIRMED, paidAt: expect.any(Date), invoiceUrl: INVOICE_URL });
    });

    it('should leave a CONFIRMED row confirmed when PAYMENT_CREATED is delivered late', async () => {
      await deliver(PAYMENT_CONFIRMED);
      await deliver(PAYMENT_CREATED);

      expect(storedPayments()).toHaveLength(1);
      expect(storedPayment().status).toBe(CONFIRMED);
    });
  });

  describe('listPlatformPayments', () => {
    beforeEach(() => {
      seedPaidPlan();
    });

    it('should return the stored invoice URL of each charge and null for a charge without one', async () => {
      seedPaymentRow({ status: OVERDUE, invoiceUrl: INVOICE_URL });
      seedPaymentRow({
        asaasPaymentId: OLDER_PAYMENT_ID,
        status: CONFIRMED,
        dueDate: new Date(`${OLDER_DUE_DATE}T00:00:00.000Z`),
        paidAt: new Date(`${OLDER_DUE_DATE}T10:00:00.000Z`),
      });

      const { payments } = await listPlatformPayments(world.prisma, trainerId);

      expect(payments.map((payment) => [payment.dueDate, payment.invoiceUrl])).toEqual([
        [DUE_DATE, INVOICE_URL],
        [OLDER_DUE_DATE, null],
      ]);
    });

    it('should return a null invoice URL for a row stored with a null one', async () => {
      seedPaymentRow({ invoiceUrl: null });

      const { payments } = await listPlatformPayments(world.prisma, trainerId);

      expect(payments[0].invoiceUrl).toBeNull();
    });

    it('should keep the fields of the payments contract unchanged', async () => {
      seedPaymentRow({ invoiceUrl: INVOICE_URL });

      const { payments } = await listPlatformPayments(world.prisma, trainerId);

      expect(Object.keys(payments[0]).sort()).toEqual(PAYMENT_KEYS);
    });

    it('should give a PAST_DUE trainer the link to pay the overdue charge', async () => {
      await deliver(PAYMENT_CREATED);
      await deliver(PAYMENT_OVERDUE);

      const { payments } = await listPlatformPayments(world.prisma, trainerId);

      expect(world.row('platformSubscription', { trainerId }).status).toBe(PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE);
      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({
        status: OVERDUE,
        amount: LIST_PRICES.PRO.monthly,
        billingType: PIX,
        dueDate: DUE_DATE,
        paidAt: null,
        invoiceUrl: INVOICE_URL,
      });
    });

    it('should list the charge as CONFIRMED with its invoice URL once the overdue charge is paid', async () => {
      await deliver(PAYMENT_CREATED);
      await deliver(PAYMENT_OVERDUE);
      await deliver(PAYMENT_RECEIVED, { invoiceUrl: undefined });

      const { payments } = await listPlatformPayments(world.prisma, trainerId);

      expect(payments).toHaveLength(1);
      expect(payments[0]).toMatchObject({ status: CONFIRMED, paidAt: NOW.toISOString(), invoiceUrl: INVOICE_URL });
    });
  });

  describe('with platform billing off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
      seedPaidPlan();
    });

    it.each([PAYMENT_CREATED, PAYMENT_OVERDUE, PAYMENT_CONFIRMED])(
      'should still create no row on %s for a subscription that is not ours',
      async (event) => {
        await deliver(event, { subscription: UNKNOWN_ASAAS_SUBSCRIPTION_ID });

        expect(world.rows(PAYMENT_MODEL)).toHaveLength(0);
      },
    );

    it('should still record PAYMENT_CREATED as a single PENDING row, as before', async () => {
      await deliver(PAYMENT_CREATED);

      expect(storedPayments()).toHaveLength(1);
      expect(storedPayment().status).toBe(PENDING);
    });

    it('should still mark the row OVERDUE and the paid plan PAST_DUE on PAYMENT_OVERDUE, as before', async () => {
      await deliver(PAYMENT_CREATED);
      await deliver(PAYMENT_OVERDUE);

      expect(storedPayments()).toHaveLength(1);
      expect(storedPayment().status).toBe(OVERDUE);
      expect(world.row('platformSubscription', { trainerId }).status).toBe(PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE);
    });
  });
});
