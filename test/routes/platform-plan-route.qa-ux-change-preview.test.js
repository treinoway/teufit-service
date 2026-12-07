import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_MINIMUM_CHARGE,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { formatDateOnly } from '../../src/helpers/date-helpers.js';
import {
  BETA_END_DATE,
  FOUNDER_PRICES,
  LIST_PRICES,
  VALID_CPF,
  enableBilling,
  restoreBillingConfig,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a60';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4c01';
const CHANGE_URL = '/trainer/platform-plan/change';
const ASAAS_CUSTOMER_ID = 'cus_preview_1';
const ASAAS_SUBSCRIPTION_ID = 'sub_preview_1';
const UPGRADE_PAYMENT_ID = 'pay_preview_upgrade';
const UPGRADE_INVOICE_URL = 'https://sandbox.asaas.com/i/preview_upgrade';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const TIER_CHANGE_KINDS = Object.freeze({ UPGRADE: 'UPGRADE', DOWNGRADE: 'DOWNGRADE' });
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];

// A monthly period that renews on 2027-02-01: stored as midnight UTC of the due date, as the webhook stores it.
const PERIOD_START = new Date('2027-01-01T00:00:00.000Z');
const PERIOD_END = new Date('2027-02-01T00:00:00.000Z');
const RENEWAL_DAY = '2027-02-01';
const YEARLY_PERIOD_END = new Date('2028-01-01T00:00:00.000Z');
const YEARLY_RENEWAL_DAY = '2028-01-01';
const NINE_DAYS_IN = new Date('2027-01-10T15:00:00.000Z');
const NINE_DAYS_IN_DAY = '2027-01-10';
const LATE_EVENING_IN_SAO_PAULO = new Date('2027-01-11T01:30:00.000Z');
const LATE_EVENING_DAY_IN_SAO_PAULO = '2027-01-10';
const NEAR_THE_RENEWAL = new Date('2027-01-30T15:00:00.000Z');
const NEAR_THE_RENEWAL_DAY = '2027-01-30';
const AFTER_THE_PERIOD = new Date('2027-02-02T15:00:00.000Z');

// Row of a paid plan of the trainer in the middle of a monthly period, at list price unless overridden.
function paidRow(tier, overrides = {}) {
  return {
    tier,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    asaasCustomerId: ASAAS_CUSTOMER_ID,
    asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
    billingCycle: MONTHLY,
    priceAmount: LIST_PRICES[tier]?.monthly ?? null,
    founderPricing: false,
    cpfCnpj: VALID_CPF,
    currentPeriodStart: PERIOD_START,
    currentPeriodEnd: PERIOD_END,
    pendingTier: null,
    pendingUpgradePaymentId: null,
    ...overrides,
  };
}

// Error fields of a response that the preview must share with POST /change.
function errorOf(res) {
  const body = res.json();
  return { statusCode: res.statusCode, error: body.error, messageCode: body.messageCode };
}

const PLANS_TO_UPGRADE = [
  ['a PRO plan at list price', paidRow(PRO), PLATINUM],
  [
    'a PRO plan at the founder price',
    paidRow(PRO, { priceAmount: FOUNDER_PRICES.PRO.monthly, founderPricing: true }),
    PLATINUM,
  ],
  [
    'a yearly PRO plan at list price',
    paidRow(PRO, { billingCycle: YEARLY, priceAmount: LIST_PRICES.PRO.yearly, currentPeriodEnd: YEARLY_PERIOD_END }),
    DIAMOND,
  ],
];

const PLANS_TO_DOWNGRADE = [
  ['a PLATINUM plan at list price', paidRow(PLATINUM), RENEWAL_DAY],
  [
    'a PLATINUM plan at the founder price',
    paidRow(PLATINUM, { priceAmount: FOUNDER_PRICES.PLATINUM.monthly, founderPricing: true }),
    RENEWAL_DAY,
  ],
  [
    'a yearly PLATINUM plan',
    paidRow(PLATINUM, { billingCycle: YEARLY, priceAmount: LIST_PRICES.PLATINUM.yearly, currentPeriodEnd: YEARLY_PERIOD_END }),
    YEARLY_RENEWAL_DAY,
  ],
];

const REFUSED_CHANGES = [
  { label: 'a trainer without a subscription row', row: null, tier: PLATINUM, status: HTTP_NOT_FOUND },
  { label: 'a FREE row', row: { tier: FREE }, tier: PLATINUM, status: HTTP_CONFLICT },
  {
    label: 'a checkout that was never paid',
    row: paidRow(PRO, { checkoutPendingSince: new Date('2027-01-10T14:00:00.000Z') }),
    tier: PLATINUM,
    status: HTTP_CONFLICT,
  },
  {
    label: 'a BETA row that paid a plan ahead of the beta end',
    row: paidRow(BETA, { pendingTier: PRO, priceAmount: FOUNDER_PRICES.PRO.monthly, founderPricing: true }),
    tier: PLATINUM,
    status: HTTP_CONFLICT,
  },
  {
    label: 'a plan with an overdue payment',
    row: paidRow(PRO, { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: PERIOD_START }),
    tier: PLATINUM,
    status: HTTP_CONFLICT,
  },
  { label: 'a plan cancelled at the end of the period', row: paidRow(PRO, { cancelAtPeriodEnd: true }), tier: PLATINUM, status: HTTP_CONFLICT },
  {
    label: 'a plan with another change pending',
    row: paidRow(PRO, { pendingTier: PLATINUM, pendingUpgradePaymentId: UPGRADE_PAYMENT_ID }),
    tier: DIAMOND,
    status: HTTP_CONFLICT,
  },
  { label: 'the tier the plan already has', row: paidRow(PRO), tier: PRO, status: HTTP_CONFLICT },
  { label: 'a tier that cannot be bought (FREE)', row: paidRow(PRO), tier: FREE, status: HTTP_BAD_REQUEST },
  { label: 'a tier that does not exist', row: paidRow(PRO), tier: 'GOLD', status: HTTP_BAD_REQUEST },
];

describe('GET /trainer/platform-plan/change/preview in api/routes/platform-plan-route.js (platform-checkout-service changeBillingTier)', () => {
  let app;
  let trainerToken;
  let studentToken;

  const authorization = (token = trainerToken) => (token ? { authorization: `Bearer ${token}` } : {});

  const preview = (tier, token) =>
    app.inject({ method: 'GET', url: `${CHANGE_URL}/preview?tier=${tier}`, headers: authorization(token) });

  const previewWithoutTier = () => app.inject({ method: 'GET', url: `${CHANGE_URL}/preview`, headers: authorization() });

  const change = (payload) => app.inject({ method: 'POST', url: CHANGE_URL, headers: authorization(), payload });

  const seedRow = async (row) => {
    if (row) await prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...row } });
  };

  const storedState = async () => ({
    subscriptions: await prisma.platformSubscription.findMany(),
    payments: await prisma.platformSubscriptionPayment.findMany(),
    students: await prisma.trainerStudent.findMany(),
  });

  const calledAsaasFunctions = () =>
    Object.entries(asaasClient)
      .filter(([, fn]) => vi.isMockFunction(fn) && fn.mock.calls.length > 0)
      .map(([name]) => name);

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer.preview@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    studentToken = app.jwt.sign({ sub: 'student-preview', email: 'student.preview@example.com', roles: [Roles.STUDENT], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NINE_DAYS_IN);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer.preview@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    enableBilling({ betaEndDate: BETA_END_DATE });
    asaasClient.getSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID, billingType: ASAAS_BILLING_TYPES.PIX });
    asaasClient.createPayment.mockResolvedValue({ id: UPGRADE_PAYMENT_ID, invoiceUrl: UPGRADE_INVOICE_URL });
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'iVBORw0KGgo', payload: '00020126580014br.gov.bcb.pix' });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe('an upgrade', () => {
    it.each(PLANS_TO_UPGRADE)('should answer exactly the amount POST /change then charges for %s', async (_label, row, tier) => {
      await seedRow(row);

      const previewed = await preview(tier);
      const changed = await change({ tier });

      expect(previewed.statusCode).toBe(HTTP_OK);
      expect(changed.statusCode).toBe(HTTP_OK);
      expect(changed.json().amount).toBeGreaterThanOrEqual(ASAAS_MINIMUM_CHARGE);
      expect(previewed.json().amount).toBe(changed.json().amount);
    });

    it.each(PLANS_TO_UPGRADE)('should answer the tier, kind UPGRADE and today as effectiveAt for %s', async (_label, row, tier) => {
      await seedRow(row);

      const res = await preview(tier);

      expect(res.json()).toEqual({ tier, kind: TIER_CHANGE_KINDS.UPGRADE, amount: expect.any(Number), effectiveAt: NINE_DAYS_IN_DAY });
    });

    it('should answer amount 0 when POST /change would apply the upgrade at once without a charge', async () => {
      vi.setSystemTime(NEAR_THE_RENEWAL);
      await seedRow(paidRow(PRO));

      const previewed = await preview(PLATINUM);
      const changed = await change({ tier: PLATINUM });

      expect(changed.json()).toMatchObject({ tier: PLATINUM, pendingTier: null, amount: 0 });
      expect(previewed.json()).toEqual({ tier: PLATINUM, kind: TIER_CHANGE_KINDS.UPGRADE, amount: 0, effectiveAt: NEAR_THE_RENEWAL_DAY });
    });

    it('should date effectiveAt by the São Paulo day, whatever the time zone of the server', async () => {
      vi.stubEnv('TZ', 'UTC');
      vi.setSystemTime(LATE_EVENING_IN_SAO_PAULO);
      await seedRow(paidRow(PRO));

      const res = await preview(PLATINUM);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().effectiveAt).toBe(LATE_EVENING_DAY_IN_SAO_PAULO);
    });
  });

  describe('a downgrade', () => {
    it.each(PLANS_TO_DOWNGRADE)('should answer kind DOWNGRADE, no amount and the renewal day for %s', async (_label, row, renewalDay) => {
      await seedRow(row);

      const res = await preview(PRO);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ tier: PRO, kind: TIER_CHANGE_KINDS.DOWNGRADE, amount: null, effectiveAt: renewalDay });
    });

    it.each(PLANS_TO_DOWNGRADE)('should answer the day POST /change then schedules the downgrade for, for %s', async (_label, row) => {
      await seedRow(row);

      const previewed = await preview(PRO);
      const changed = await change({ tier: PRO });

      expect(changed.statusCode).toBe(HTTP_OK);
      expect(previewed.json().effectiveAt).toBe(formatDateOnly(changed.json().effectiveAt));
    });
  });

  describe('no side effects', () => {
    it.each([
      ['an upgrade', paidRow(PRO), PLATINUM],
      ['an upgrade applied without a charge', paidRow(PRO), PLATINUM, NEAR_THE_RENEWAL],
      ['a downgrade', paidRow(PLATINUM), PRO],
    ])('should neither call Asaas nor write anything when previewing %s', async (_label, row, tier, now = NINE_DAYS_IN) => {
      vi.setSystemTime(now);
      await seedRow(row);
      const before = await storedState();

      const res = await preview(tier);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(calledAsaasFunctions()).toEqual([]);
      await expect(storedState()).resolves.toEqual(before);
    });

    it('should answer the same preview twice in a row', async () => {
      await seedRow(paidRow(PRO));

      const first = await preview(PLATINUM);
      const second = await preview(PLATINUM);

      expect(first.statusCode).toBe(HTTP_OK);
      expect(second.json()).toEqual(first.json());
    });
  });

  describe('refusals shared with POST /change', () => {
    it.each(REFUSED_CHANGES)('should answer $status like POST /change for $label', async ({ row, tier, status }) => {
      await seedRow(row);

      const previewed = await preview(tier);
      const changed = await change({ tier });

      expect(previewed.statusCode).toBe(status);
      expect(errorOf(previewed)).toEqual(errorOf(changed));
    });

    it('should answer 409 like POST /change for an upgrade once the paid period is over', async () => {
      vi.setSystemTime(AFTER_THE_PERIOD);
      await seedRow(paidRow(PRO));

      const previewed = await preview(PLATINUM);
      const changed = await change({ tier: PLATINUM });

      expect(previewed.statusCode).toBe(HTTP_CONFLICT);
      expect(errorOf(previewed)).toEqual(errorOf(changed));
    });

    it('should answer 400 with the validation error contract when the tier is missing', async () => {
      await seedRow(paidRow(PRO));

      const res = await previewWithoutTier();

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed', details: expect.any(Array) });
    });

    it('should answer the unified error contract on a refusal', async () => {
      await seedRow({ tier: FREE });

      const res = await preview(PLATINUM);

      expect(Object.keys(res.json())).toEqual(expect.arrayContaining(['error', 'messageCode', 'message', 'details']));
    });

    it('should not call Asaas nor write anything on a refusal', async () => {
      await seedRow(paidRow(PRO, { cancelAtPeriodEnd: true }));
      const before = await storedState();

      await preview(PLATINUM);

      expect(calledAsaasFunctions()).toEqual([]);
      await expect(storedState()).resolves.toEqual(before);
    });
  });

  describe('access', () => {
    it('should answer 401 without a token', async () => {
      await seedRow(paidRow(PRO));

      const res = await preview(PLATINUM, null);

      expect(res.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('should answer 403 to a student', async () => {
      await seedRow(paidRow(PRO));

      const res = await preview(PLATINUM, studentToken);

      expect(res.statusCode).toBe(HTTP_FORBIDDEN);
    });

    it('should answer 404 while platform billing is off, as the other billing-only routes', async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      await seedRow(paidRow(PRO));

      const res = await preview(PLATINUM);

      expect(res.statusCode).toBe(HTTP_NOT_FOUND);
      expect(calledAsaasFunctions()).toEqual([]);
    });
  });
});
