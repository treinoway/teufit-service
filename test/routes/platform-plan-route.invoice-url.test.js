import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { LIST_PRICES, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { PRO } = PLATFORM_PLAN_TIERS;
const { PIX } = ASAAS_BILLING_TYPES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const TRAINER_EMAIL = 'trainer@example.com';
const ASAAS_SUBSCRIPTION_ID = 'sub_route_invoice_1';
const PAYMENT_ID = 'pay_route_invoice_1';
const DUE_DATE = '2027-03-10';
const INVOICE_URL = 'https://sandbox.asaas.com/i/pay_route_invoice_1';
const PAYMENTS_URL = '/trainer/platform-plan/payments';
const WEBHOOK_URL = '/webhooks/asaas';
const WEBHOOK_TOKEN_HEADER = 'asaas-access-token';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent'];

describe('platform-plan-route GET /trainer/platform-plan/payments invoice URL (with asaas-webhook-route)', () => {
  let app;
  let trainerToken;
  let subscriptionId;

  const listPayments = () =>
    app.inject({ method: 'GET', url: PAYMENTS_URL, headers: { authorization: `Bearer ${trainerToken}` } });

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
          externalReference: `tier:${PRO}:trainer:${TRAINER_ID}`,
          status: ASAAS_PAYMENT_STATUSES.PENDING,
          invoiceUrl: INVOICE_URL,
          ...payment,
        },
      },
    });

  const seedPaymentRow = (data = {}) =>
    prisma.platformSubscriptionPayment.create({
      data: {
        subscriptionId,
        asaasPaymentId: PAYMENT_ID,
        amount: LIST_PRICES.PRO.monthly,
        billingType: PIX,
        status: ASAAS_PAYMENT_STATUSES.OVERDUE,
        dueDate: new Date(`${DUE_DATE}T00:00:00.000Z`),
        ...data,
      },
    });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: TRAINER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: TRAINER_EMAIL, firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    const subscription = await prisma.platformSubscription.create({
      data: {
        trainerId: TRAINER_ID,
        tier: PRO,
        status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
        asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
        billingCycle: ASAAS_CYCLES.MONTHLY,
      },
    });
    subscriptionId = subscription.id;
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should serialize the stored invoice URL of a charge', async () => {
    await seedPaymentRow({ invoiceUrl: INVOICE_URL });

    const res = await listPayments();

    expect(res.statusCode).toBe(200);
    expect(res.json().payments[0].invoiceUrl).toBe(INVOICE_URL);
  });

  it('should serialize a null invoice URL for a charge stored without one', async () => {
    await seedPaymentRow();

    const res = await listPayments();

    expect(res.statusCode).toBe(200);
    expect(res.json().payments[0]).toHaveProperty('invoiceUrl', null);
  });

  it('should list an overdue charge with the invoice URL the Asaas webhook delivered', async () => {
    await postWebhook(ASAAS_WEBHOOK_EVENTS.PAYMENT_CREATED);
    await postWebhook(ASAAS_WEBHOOK_EVENTS.PAYMENT_OVERDUE, { status: ASAAS_PAYMENT_STATUSES.OVERDUE });

    const res = await listPayments();

    expect(res.statusCode).toBe(200);
    expect(res.json().payments).toHaveLength(1);
    expect(res.json().payments[0]).toMatchObject({
      status: ASAAS_PAYMENT_STATUSES.OVERDUE,
      dueDate: DUE_DATE,
      invoiceUrl: INVOICE_URL,
    });
  });

  it('should answer 404 for the payments list while platform billing is off', async () => {
    restoreBillingConfig();
    await seedPaymentRow({ invoiceUrl: INVOICE_URL });

    const res = await listPayments();

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ messageCode: 'resource.notFound' });
  });
});
