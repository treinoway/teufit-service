import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_CYCLES, ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { cancelPlanSchema, getPlatformPlanSchema } from '../../api/schemas/platform-plan-route.schema.js';
import { getMeSchema } from '../../api/schemas/user-route.schema.js';
import { errorResponseSchema } from '../../api/schemas/error-response.schema.js';
import { BETA_END_DATE, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, restoreStripeConfig, stripeApiError, stripeSubscription, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';
import {
  EIGHT_DAYS_AFTER_PAYING,
  GUARANTEE_ENDS_AT,
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  NOT_ELIGIBLE_WITHOUT_END,
  PAID_AT,
  PERIOD_END,
  PERIOD_START,
  REFUND_FAILED,
  REFUND_FAILED_EN_US,
  REFUND_FAILED_PT_BR,
  SECOND_PAYMENT_ID,
  firstPaymentData,
  paidPlanRow,
} from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, BETA } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED, PENDING } = ASAAS_PAYMENT_STATUSES;
const STRIPE_CUSTOMER_ID = 'cus_guarantee_route';
const STRIPE_SUBSCRIPTION_ID = 'sub_guarantee_route';
const FIRST_INVOICE_ID = 'in_guarantee_route_first';
const FIRST_PAYMENT_INTENT_ID = 'pi_guarantee_route_first';
const STRIPE_LINK = Object.freeze({ asaasCustomerId: null, asaasSubscriptionId: null, cpfCnpj: null, stripeCustomerId: STRIPE_CUSTOMER_ID, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID });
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

describe('7-day guarantee in api/routes/platform-plan-route.js and the platform plan payload', () => {
  let app;
  let stripe;
  let trainerToken;

  const authorization = () => ({ authorization: `Bearer ${trainerToken}` });

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: authorization() });

  const postCancel = (headers = {}) => app.inject({ method: 'POST', url: CANCEL_URL, headers: { ...authorization(), ...headers } });

  const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

  const storedStripePayment = () => prisma.platformSubscriptionPayment.findUnique({ where: { stripeInvoiceId: FIRST_INVOICE_ID } });

  const seedStripePaidPlan = async () => {
    const subscription = await seedSubscription(paidPlanRow(STRIPE_LINK));
    await prisma.platformSubscriptionPayment.create({
      data: firstPaymentData(subscription.id, { asaasPaymentId: null, stripeInvoiceId: FIRST_INVOICE_ID, stripePaymentIntentId: FIRST_PAYMENT_INTENT_ID }),
    });
    stripe.state.subscriptions.set(
      STRIPE_SUBSCRIPTION_ID,
      stripeSubscription({ id: STRIPE_SUBSCRIPTION_ID, customer: STRIPE_CUSTOMER_ID, tier: PRO, cycle: ASAAS_CYCLES.MONTHLY, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: TRAINER_ID }),
    );
  };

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
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    stripe.reset();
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
      await seedStripePaidPlan();
    });

    it('should answer 200 with the plan ended and refunded true', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ cancelAtPeriodEnd: false, refunded: true });
    });

    it('should refund the payment at Stripe and move the trainer to FREE', async () => {
      await postCancel();

      expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
      expect(stripe.refunds.create.mock.calls[0][0]).toEqual({ payment_intent: FIRST_PAYMENT_INTENT_ID });
      await expect(storedStripePayment()).resolves.toMatchObject({ status: REFUNDED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: FREE, stripeSubscriptionId: null, cancelAtPeriodEnd: false });
    });

    it('should answer a plan that is FREE and no longer under guarantee afterwards', async () => {
      await postCancel();

      const res = await getPlan();

      expect(res.json()).toMatchObject({ tier: FREE, cancelAtPeriodEnd: false, guarantee: { eligible: false } });
    });
  });

  describe('POST /trainer/platform-plan/cancel when Stripe refuses the refund', () => {
    beforeEach(async () => {
      await seedStripePaidPlan();
      stripe.refunds.create.mockRejectedValue(stripeApiError());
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

    it('should not expose what Stripe answered', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_BAD_GATEWAY);
      expect(res.body).not.toMatch(/stripe/i);
    });

    it('should keep the paid plan and the payment CONFIRMED', async () => {
      await postCancel();

      expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
      await expect(storedStripePayment()).resolves.toMatchObject({ status: CONFIRMED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: PRO, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID, cancelAtPeriodEnd: false });
    });
  });

  describe('POST /trainer/platform-plan/cancel outside the guarantee', () => {
    beforeEach(async () => {
      await seedStripePaidPlan();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);
    });

    it('should answer 200 with the cancellation scheduled and refunded false', async () => {
      const res = await postCancel();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ cancelAtPeriodEnd: true, refunded: false });
    });

    it('should keep the plan until the period ends and ask for no refund', async () => {
      await postCancel();

      expect(stripe.refunds.create).not.toHaveBeenCalled();
      await expect(storedStripePayment()).resolves.toMatchObject({ status: CONFIRMED });
      await expect(storedSubscription()).resolves.toMatchObject({ tier: PRO, cancelAtPeriodEnd: true });
    });
  });
});
