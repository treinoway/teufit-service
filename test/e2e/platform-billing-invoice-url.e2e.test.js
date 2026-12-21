import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { authHeader, createTrainer } from '../helpers/billing-fixtures.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { LIST_PRICES, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { PRO } = PLATFORM_PLAN_TIERS;
const { PIX } = ASAAS_BILLING_TYPES;
const { PAYMENT_CREATED, PAYMENT_OVERDUE, PAYMENT_RECEIVED } = ASAAS_WEBHOOK_EVENTS;
const PAYMENTS_URL = '/trainer/platform-plan/payments';
const WEBHOOK_URL = '/webhooks/asaas';
const WEBHOOK_TOKEN_HEADER = 'asaas-access-token';
const ASAAS_SUBSCRIPTION_ID = 'sub_e2e_invoice_url_1';
const PAYMENT_ID = 'pay_e2e_invoice_url_1';
const DUE_DATE = '2027-03-10';
const INVOICE_URL = 'https://sandbox.asaas.com/i/pay_e2e_invoice_url_1';

e2eDescribe('e2e: invoice URL of platform billing charges', () => {
  let app;
  let trainerId;
  let accessToken;

  const postWebhook = (event, payment = {}) =>
    app.inject({
      method: 'POST',
      url: WEBHOOK_URL,
      headers: { [WEBHOOK_TOKEN_HEADER]: config.asaas.webhookSecret },
      payload: {
        event,
        payment: {
          id: PAYMENT_ID,
          subscription: ASAAS_SUBSCRIPTION_ID,
          value: LIST_PRICES.PRO.monthly,
          dueDate: DUE_DATE,
          billingType: PIX,
          externalReference: `tier:${PRO}:trainer:${trainerId}`,
          invoiceUrl: INVOICE_URL,
          ...payment,
        },
      },
    });

  const listPayments = async () => {
    const res = await app.inject({ method: 'GET', url: PAYMENTS_URL, headers: authHeader(accessToken) });
    expect(res.statusCode).toBe(200);
    return res.json().payments;
  };

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    enableBilling();
    ({ trainerId, accessToken } = await createTrainer(app));
    const paidPlan = {
      tier: PRO,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
      billingCycle: ASAAS_CYCLES.MONTHLY,
      trialEndsAt: null,
    };
    await prisma.platformSubscription.upsert({ where: { trainerId }, create: { trainerId, ...paidPlan }, update: paidPlan });
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should list a pending charge with the invoice URL of PAYMENT_CREATED', async () => {
    await postWebhook(PAYMENT_CREATED);

    const payments = await listPayments();

    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.PENDING, dueDate: DUE_DATE, paidAt: null, invoiceUrl: INVOICE_URL });
  });

  it('should give a PAST_DUE trainer the link of the overdue charge', async () => {
    await postWebhook(PAYMENT_CREATED);
    await postWebhook(PAYMENT_OVERDUE, { invoiceUrl: undefined });

    const payments = await listPayments();

    const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId } });
    expect(subscription.status).toBe(PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.OVERDUE, invoiceUrl: INVOICE_URL });
  });

  it('should store the invoice URL when PAYMENT_OVERDUE is the first event of the charge', async () => {
    await postWebhook(PAYMENT_OVERDUE);

    const row = await prisma.platformSubscriptionPayment.findUnique({ where: { asaasPaymentId: PAYMENT_ID } });

    expect(row).toMatchObject({ status: ASAAS_PAYMENT_STATUSES.OVERDUE, invoiceUrl: INVOICE_URL });
  });

  it('should confirm the same charge when it is paid, keeping its invoice URL', async () => {
    await postWebhook(PAYMENT_CREATED);
    await postWebhook(PAYMENT_OVERDUE);
    await postWebhook(PAYMENT_RECEIVED, { invoiceUrl: undefined });

    const payments = await listPayments();

    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
      paidAt: expect.any(String),
      invoiceUrl: INVOICE_URL,
    });
  });

  it('should list a null invoice URL for a charge whose events carried none', async () => {
    await postWebhook(PAYMENT_CREATED, { invoiceUrl: undefined });

    const payments = await listPayments();

    expect(payments).toHaveLength(1);
    expect(payments[0].invoiceUrl).toBeNull();
  });
});
