import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { getPlatformPlanSchema } from '../../api/schemas/platform-plan-route.schema.js';
import { getMeSchema } from '../../api/schemas/user-route.schema.js';
import { BETA_END_DATE, LIST_PRICES, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  PAID_EARLY_AT,
  PAID_PERIOD_END_MONTHLY,
  PAID_PERIOD_START,
  betaRowPaidEarly,
} from '../helpers/platform-billing-early-paid-beta.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const PLAN_URL = '/trainer/platform-plan';
const HTTP_OK = 200;
const FIELD = 'currentPeriodStart';
const NULLABLE_DATE_TIME = Object.freeze({ type: 'string', format: 'date-time', nullable: true });
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const RUNNING_PERIOD_START = new Date('2026-12-01T00:00:00.000Z');
const RUNNING_PERIOD_END = new Date('2027-01-01T00:00:00.000Z');
const BILLING_FLAG_STATES = [
  ['on', true],
  ['off', false],
];
const ROWS_WITH_A_PERIOD = [
  ['a BETA row that paid its first charge early', betaRowPaidEarly(), PAID_PERIOD_START, PAID_PERIOD_END_MONTHLY],
  [
    'an ordinary paid row',
    betaRowPaidEarly({
      tier: PRO,
      pendingTier: null,
      founderPricing: false,
      founderEligibleUntil: null,
      priceAmount: LIST_PRICES.PRO.monthly,
      currentPeriodStart: RUNNING_PERIOD_START,
      currentPeriodEnd: RUNNING_PERIOD_END,
    }),
    RUNNING_PERIOD_START,
    RUNNING_PERIOD_END,
  ],
];
const ROWS_WITHOUT_A_PERIOD_START = [
  ['a BETA row that never checked out', { tier: BETA }],
  ['a FREE row', { tier: FREE }],
  ['a paid row that only stored the end of its period', { tier: PRO, currentPeriodEnd: RUNNING_PERIOD_END }],
];

// Serializes the instant a plan field carries (a Date from the service, a string from the API) as ISO, keeping null and undefined.
function asIso(value) {
  return value === null || value === undefined ? value : new Date(value).toISOString();
}

describe('currentPeriodStart in the platform plan', () => {
  let app;
  let trainerToken;

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: { authorization: `Bearer ${trainerToken}` } });

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PAID_EARLY_AT);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('response schemas', () => {
    it('should declare the field as a nullable date-time in GET /trainer/platform-plan', () => {
      expect(getPlatformPlanSchema.response[HTTP_OK].properties[FIELD]).toMatchObject(NULLABLE_DATE_TIME);
    });

    it('should declare the field as a nullable date-time in /me.platformPlan', () => {
      expect(getMeSchema.response[HTTP_OK].properties.platformPlan.properties[FIELD]).toMatchObject(NULLABLE_DATE_TIME);
    });

    it('should keep declaring currentPeriodEnd next to it in both', () => {
      expect(getPlatformPlanSchema.response[HTTP_OK].properties.currentPeriodEnd).toMatchObject(NULLABLE_DATE_TIME);
      expect(getMeSchema.response[HTTP_OK].properties.platformPlan.properties.currentPeriodEnd).toMatchObject(NULLABLE_DATE_TIME);
    });
  });

  describe.each(BILLING_FLAG_STATES)('with platform billing %s', (_label, enabled) => {
    beforeEach(() => {
      setBillingConfig({ enabled, betaEndDate: BETA_END_DATE });
    });

    describe.each(ROWS_WITH_A_PERIOD)('for %s', (_rowLabel, row, periodStart, periodEnd) => {
      beforeEach(async () => {
        await seedSubscription(row);
      });

      it('should answer the start of the period as an ISO date-time in GET /trainer/platform-plan', async () => {
        const res = await getPlan();

        expect(res.statusCode).toBe(HTTP_OK);
        expect(res.json()[FIELD]).toBe(periodStart.toISOString());
      });

      it('should keep answering the end of the period next to it', async () => {
        const res = await getPlan();

        expect(res.json()).toMatchObject({ tier: row.tier, currentPeriodEnd: periodEnd.toISOString() });
      });

      it('should answer the start of the period in /me.platformPlan', async () => {
        const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

        expect(asIso(platformPlan[FIELD])).toBe(periodStart.toISOString());
      });
    });

    describe.each(ROWS_WITHOUT_A_PERIOD_START)('for %s', (_rowLabel, row) => {
      beforeEach(async () => {
        await seedSubscription(row);
      });

      it('should answer null in GET /trainer/platform-plan', async () => {
        const res = await getPlan();

        expect(res.json()).toHaveProperty(FIELD, null);
      });

      it('should answer null in /me.platformPlan', async () => {
        const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

        expect(platformPlan).toHaveProperty(FIELD, null);
      });
    });

    describe('for a trainer without a subscription row', () => {
      it('should answer null next to a null currentPeriodEnd in GET /trainer/platform-plan', async () => {
        const res = await getPlan();

        expect(res.json()).toHaveProperty('currentPeriodEnd', null);
        expect(res.json()).toHaveProperty(FIELD, null);
      });

      it('should answer null in /me.platformPlan', async () => {
        const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

        expect(platformPlan).toHaveProperty(FIELD, null);
      });
    });
  });
});
