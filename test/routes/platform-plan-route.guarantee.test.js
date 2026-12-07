import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-guarantee-world.js')).createGuaranteeAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { AppError } from '../../src/errors/app-error.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { cancelPlanSchema, getPlatformPlanSchema } from '../../api/schemas/platform-plan-route.schema.js';
import { getMeSchema } from '../../api/schemas/user-route.schema.js';
import { errorResponseSchema } from '../../api/schemas/error-response.schema.js';
import { BETA_END_DATE, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  EIGHT_DAYS_AFTER_PAYING,
  FIRST_PAYMENT_ID,
  GUARANTEE_ENDS_AT,
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  NOT_ELIGIBLE_WITHOUT_END,
  PAID_AT,
  REFUND_FAILED,
  REFUND_FAILED_EN_US,
  REFUND_FAILED_PT_BR,
  SECOND_PAYMENT_ID,
  firstPaymentData,
  paidPlanRow,
} from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED, PENDING } = ASAAS_PAYMENT_STATUSES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const PLAN_URL = '/trainer/platform-plan';
const CANCEL_URL = '/trainer/platform-plan/cancel';
const LANGUAGE_HEADER = 'app-language';
const HTTP_OK = 200;
const HTTP_BAD_GATEWAY = 502;
const FIELD = 'guarantee';
const GUARANTEE_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    eligible: { type: 'boolean' },
    endsAt: { type: 'string', format: 'date-time', nullable: true },
  },
});
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent'];
const ONE_OVER_THE_AI_LIMIT = GUARANTEE_MAX_AI_ACTIONS + 1;
const ROWS_WITHOUT_A_GUARANTEE = [
  ['a FREE row', { tier: FREE }],
  ['a BETA row that never checked out', { tier: BETA }],
  ['a paid row without any stored payment', paidPlanRow()],
];

// Serializes the instant a plan field carries (a Date from the service, a string from the API) as ISO, keeping null and undefined.
function asIso(value) {
  return value === null || value === undefined ? value : new Date(value).toISOString();
}

// Builds the error the Asaas client throws when the refund endpoint answers an error status.
function asaasRefused() {
  return new AppError({
    httpStatus: HTTP_BAD_GATEWAY,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: 'Asaas API returned 400',
    details: { asaasStatus: 400, asaasBody: { errors: [{ code: 'invalid_action' }] } },
  });
}

describe('7-day guarantee in api/routes/platform-plan-route.js and the platform plan payload', () => {
  let app;
  let trainerToken;

  const authorization = () => ({ authorization: `Bearer ${trainerToken}` });

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: authorization() });

  const postCancel = (headers = {}) => app.inject({ method: 'POST', url: CANCEL_URL, headers: { ...authorization(), ...headers } });

  const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

  const storedPayment = (asaasPaymentId = FIRST_PAYMENT_ID) => prisma.platformSubscriptionPayment.findUnique({ where: { asaasPaymentId } });

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedPayment = async (overrides = {}) => {
    const subscription = await storedSubscription();
    await prisma.platformSubscriptionPayment.create({ data: firstPaymentData(subscription.id, overrides) });
  };

  const seedPaidPlanWithFirstPayment = async () => {
    await seedSubscription(paidPlanRow());
    await seedPayment();
  };

  const seedAiActions = async (count) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiUsageEvent.create({
        data: { trainerId: TRAINER_ID, studentId: null, action: 'chat', billingMonth: '2026-12', createdAt: INSIDE_GUARANTEE },
      });
    }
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
    vi.setSystemTime(INSIDE_GUARANTEE);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    asaasClient.refundPayment.mockResolvedValue({ id: FIRST_PAYMENT_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.cancelSubscriptionAtNextCycle.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    setBillingConfig({ enabled: true, betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('response schemas', () => {
    it('should declare guarantee with eligible and a nullable date-time endsAt in GET /trainer/platform-plan', () => {
      expect(getPlatformPlanSchema.response[HTTP_OK].properties[FIELD]).toMatchObject(GUARANTEE_SCHEMA);
    });

    it('should declare guarantee with eligible and a nullable date-time endsAt in /me.platformPlan', () => {
      expect(getMeSchema.response[HTTP_OK].properties.platformPlan.properties[FIELD]).toMatchObject(GUARANTEE_SCHEMA);
    });

    it('should declare refunded as a boolean in the 200 of POST /trainer/platform-plan/cancel', () => {
      expect(cancelPlanSchema.response[HTTP_OK].properties.refunded).toMatchObject({ type: 'boolean' });
    });

    it('should keep declaring cancelAtPeriodEnd in the 200 of the cancel route', () => {
      expect(cancelPlanSchema.response[HTTP_OK].properties.cancelAtPeriodEnd).toMatchObject({ type: 'boolean' });
    });

    it('should declare the 502 of the cancel route with the standard error shape', () => {
      expect(cancelPlanSchema.response[HTTP_BAD_GATEWAY]).toEqual(errorResponseSchema);
    });
  });

  describe('GET /trainer/platform-plan with platform billing on', () => {
    it('should answer an eligible guarantee with its end for a plan paid two days ago', async () => {
      await seedPaidPlanWithFirstPayment();

      const res = await getPlan();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()[FIELD]).toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT.toISOString() });
    });

    it('should answer not eligible but still the end of the guarantee 8 days after paying', async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      const res = await getPlan();

      expect(res.json()[FIELD]).toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT.toISOString() });
    });

    it('should answer not eligible after 21 iArnold actions since the payment', async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiActions(ONE_OVER_THE_AI_LIMIT);

      const res = await getPlan();

      expect(res.json()[FIELD]).toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT.toISOString() });
    });

    it('should answer not eligible without an end once a second payment was confirmed', async () => {
      await seedPaidPlanWithFirstPayment();
      await seedPayment({ asaasPaymentId: SECOND_PAYMENT_ID, paidAt: INSIDE_GUARANTEE });

      const res = await getPlan();

      expect(res.json()[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should answer not eligible without an end while the checkout is unpaid', async () => {
      await seedSubscription(paidPlanRow({ tier: FREE, checkoutPendingSince: PAID_AT }));
      await seedPayment({ status: PENDING, paidAt: null });

      const res = await getPlan();

      expect(res.json()[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it.each(ROWS_WITHOUT_A_GUARANTEE)('should answer not eligible without an end for %s', async (_label, row) => {
      await seedSubscription(row);

      const res = await getPlan();

      expect(res.json()[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should answer not eligible without an end for a trainer without a subscription row', async () => {
      const res = await getPlan();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });
  });

  describe('/me.platformPlan (buildPlatformPlanForMe) with platform billing on', () => {
    it('should carry an eligible guarantee with its end for a plan paid two days ago', async () => {
      await seedPaidPlanWithFirstPayment();

      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan[FIELD]).toMatchObject({ eligible: true });
      expect(asIso(platformPlan[FIELD].endsAt)).toBe(GUARANTEE_ENDS_AT.toISOString());
    });

    it('should carry a guarantee that is not eligible 8 days after paying', async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan[FIELD]).toMatchObject({ eligible: false });
      expect(asIso(platformPlan[FIELD].endsAt)).toBe(GUARANTEE_ENDS_AT.toISOString());
    });

    it('should carry not eligible without an end for a trainer without a subscription row', async () => {
      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });
  });

  describe('the plan payload with platform billing off', () => {
    beforeEach(async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      await seedPaidPlanWithFirstPayment();
    });

    it('should answer not eligible without an end in GET /trainer/platform-plan, even for a payment made two days ago', async () => {
      const res = await getPlan();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should carry not eligible without an end in /me.platformPlan', async () => {
      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan[FIELD]).toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });
  });

  describe('POST /trainer/platform-plan/cancel inside the guarantee', () => {
    beforeEach(async () => {
      await seedPaidPlanWithFirstPayment();
    });

    it('should answer 200 with the plan ended and refunded true', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ cancelAtPeriodEnd: false, refunded: true });
    });

    it('should refund the payment at Asaas and move the trainer to FREE', async () => {
      await postCancel();

      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
      expect(asaasClient.refundPayment.mock.calls[0][2]).toBe(FIRST_PAYMENT_ID);
      await expect(storedPayment()).resolves.toMatchObject({ status: REFUNDED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: FREE, asaasSubscriptionId: null, cancelAtPeriodEnd: false });
    });

    it('should answer a plan that is FREE and no longer under guarantee afterwards', async () => {
      await postCancel();

      const res = await getPlan();

      expect(res.json()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false, guarantee: { eligible: false } });
    });
  });

  describe('POST /trainer/platform-plan/cancel when Asaas refuses the refund', () => {
    beforeEach(async () => {
      await seedPaidPlanWithFirstPayment();
      asaasClient.refundPayment.mockRejectedValue(asaasRefused());
    });

    it('should answer 502 with the unified error contract of PLATFORM_PLAN_REFUND_FAILED', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_BAD_GATEWAY);
      expect(res.json()).toMatchObject({ error: REFUND_FAILED.error, messageCode: REFUND_FAILED.messageCode, message: REFUND_FAILED_PT_BR });
    });

    it('should translate the message to English for app-language en-US', async () => {
      const res = await postCancel({ [LANGUAGE_HEADER]: 'en-US' });

      expect(res.json()).toMatchObject({ messageCode: REFUND_FAILED.messageCode, message: REFUND_FAILED_EN_US });
    });

    it('should not expose what Asaas answered', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_BAD_GATEWAY);
      expect(res.body).not.toContain('invalid_action');
    });

    it('should keep the paid plan and the payment CONFIRMED', async () => {
      await postCancel();

      expect(asaasClient.refundPayment).toHaveBeenCalledTimes(1);
      await expect(storedPayment()).resolves.toMatchObject({ status: CONFIRMED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: PRO, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID, cancelAtPeriodEnd: false });
    });
  });

  describe('POST /trainer/platform-plan/cancel outside the guarantee', () => {
    beforeEach(async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);
    });

    it('should answer 200 with the cancellation scheduled and refunded false', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ cancelAtPeriodEnd: true, refunded: false });
    });

    it('should keep the plan until the period ends and ask for no refund', async () => {
      await postCancel();

      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
      await expect(storedPayment()).resolves.toMatchObject({ status: CONFIRMED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
    });
  });

  describe('POST /trainer/platform-plan/cancel with platform billing off (regression guard)', () => {
    beforeEach(async () => {
      setBillingConfig({ enabled: false });
      await seedPaidPlanWithFirstPayment();
    });

    it('should schedule the cancellation as before, even for a payment made two days ago', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toMatchObject({ cancelAtPeriodEnd: true });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: PRO, cancelAtPeriodEnd: true, asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID });
    });

    it('should ask for no refund and keep the payment CONFIRMED', async () => {
      const res = await postCancel();

      expect(res.json().refunded ?? false).toBe(false);
      expect(asaasClient.refundPayment).not.toHaveBeenCalled();
      await expect(storedPayment()).resolves.toMatchObject({ status: CONFIRMED });
    });
  });
});
