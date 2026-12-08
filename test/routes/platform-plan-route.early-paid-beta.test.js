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
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { BETA_END, BETA_END_DATE, createLogger, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_PAYMENT_ID,
  FOUNDER_PRO_MONTHLY,
  PAID_EARLY_AT,
  PAID_PERIOD_END_MONTHLY,
  PAID_PERIOD_START,
  betaRowPaidEarly,
  betaRowWithOpenCheckout,
  firstChargeOf,
} from '../helpers/platform-billing-early-paid-beta.js';

const { PRO, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const STUDENT_IDS = [
  'a0000000-0000-4000-8000-000000000001',
  'a0000000-0000-4000-8000-000000000002',
  'a0000000-0000-4000-8000-000000000003',
  'a0000000-0000-4000-8000-000000000004',
];
const PLAN_URL = '/trainer/platform-plan';
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const BETA_LIMITS_IN_THE_RESPONSE = Object.freeze({
  studentCap: null,
  aiActionsPerStudent: null,
  aiActionsTrainerCap: PLAN_LIMITS.BETA.aiActionsTrainerCap,
  branding: true,
  championships: true,
});

describe('GET /trainer/platform-plan for a BETA trainer who paid the first charge early', () => {
  let app;
  let trainerToken;

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: { authorization: `Bearer ${trainerToken}` } });

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedActiveStudents = async () => {
    for (const studentId of STUDENT_IDS) await prisma.trainerStudent.create({ data: { trainerId: TRAINER_ID, studentId } });
  };

  const seedConfirmedFirstCharge = async () => {
    const subscription = await prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });
    await prisma.platformSubscriptionPayment.create({
      data: {
        subscriptionId: subscription.id,
        asaasPaymentId: EARLY_PAYMENT_ID,
        amount: FOUNDER_PRO_MONTHLY,
        status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
        dueDate: PAID_PERIOD_START,
        paidAt: PAID_EARLY_AT,
        billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
      },
    });
  };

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
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('once the webhook confirmed a charge that is due after the beta', () => {
    beforeEach(async () => {
      await seedSubscription(betaRowWithOpenCheckout());
      await seedActiveStudents();
      await handleWebhookEvent(
        prisma,
        { event: ASAAS_WEBHOOK_EVENTS.PAYMENT_CONFIRMED, payment: firstChargeOf(TRAINER_ID) },
        createLogger(),
      );
    });

    it('should still answer tier BETA with the BETA limits', async () => {
      const res = await getPlan();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: BETA, status: ACTIVE, limits: BETA_LIMITS_IN_THE_RESPONSE });
    });

    it('should answer the bought tier as the pending tier', async () => {
      const res = await getPlan();

      expect(res.json().pendingTier).toBe(PRO);
    });

    it('should report every student as active with no cap', async () => {
      const res = await getPlan();

      expect(res.json().usage.students).toEqual({ active: STUDENT_IDS.length, blocked: 0, cap: null });
    });
  });

  describe('regression guards: the row as the early payment leaves it', () => {
    beforeEach(async () => {
      await seedSubscription(betaRowPaidEarly());
      await seedConfirmedFirstCharge();
      await seedActiveStudents();
    });

    it('should answer tier BETA with the BETA limits', async () => {
      const res = await getPlan();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: BETA, status: ACTIVE, limits: BETA_LIMITS_IN_THE_RESPONSE });
    });

    it('should answer the pending tier, the terms of the bought plan and the end of the paid period', async () => {
      const res = await getPlan();

      expect(res.json()).toMatchObject({
        pendingTier: PRO,
        billingCycle: ASAAS_CYCLES.MONTHLY,
        priceAmount: FOUNDER_PRO_MONTHLY,
        currentPeriodEnd: PAID_PERIOD_END_MONTHLY.toISOString(),
        cancelAtPeriodEnd: false,
        betaEndsAt: BETA_END.toISOString(),
        paymentMethod: { billingType: ASAAS_BILLING_TYPES.CREDIT_CARD },
      });
    });

    it('should answer the founder price as active', async () => {
      const res = await getPlan();

      expect(res.json().founder).toMatchObject({ eligible: true, active: true, expiresAt: null });
    });

    it('should answer tier BETA with the BETA limits in /me.platformPlan', async () => {
      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan).toMatchObject({ tier: BETA, pendingTier: PRO, limits: BETA_LIMITS_IN_THE_RESPONSE });
    });
  });
});
