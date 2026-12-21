import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-guarantee-world.js')).createGuaranteeAsaasClientMock(),
);

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  ASAAS_PAYMENT_STATUSES,
  GUARANTEE_MAX_AI_ACTIONS,
  GUARANTEE_MAX_AI_MESSAGES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { getPlatformPlanSchema } from '../../api/schemas/platform-plan-route.schema.js';
import { BETA_END_DATE, DAY_MS, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import {
  BEFORE_PAYING,
  EIGHT_DAYS_AFTER_PAYING,
  INSIDE_GUARANTEE,
  PAID_AT,
  SECOND_PAYMENT_ID,
  firstPaymentData,
  paidPlanRow,
} from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { REFUNDED, PENDING } = ASAAS_PAYMENT_STATUSES;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5c';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bee';
const PLAN_URL = '/trainer/platform-plan';
const HTTP_OK = 200;
const REASON_FIELD = 'guaranteeReason';
const GUARANTEE_KEYS = ['eligible', 'endsAt'];
const MODELS = [
  'user',
  'trainer',
  'platformSubscription',
  'platformSubscriptionPayment',
  'trainerStudent',
  'aiUsageEvent',
  'aiMessageEvent',
];
const GUARANTEE_REASONS = Object.freeze({
  OTHER_PAYMENT: 'OTHER_PAYMENT',
  WINDOW_ENDED: 'WINDOW_ENDED',
  AI_ACTIONS_EXCEEDED: 'AI_ACTIONS_EXCEEDED',
  AI_MESSAGES_EXCEEDED: 'AI_MESSAGES_EXCEEDED',
});
const ONE_OVER_THE_ACTIONS_LIMIT = GUARANTEE_MAX_AI_ACTIONS + 1;
const ONE_OVER_THE_MESSAGES_LIMIT = GUARANTEE_MAX_AI_MESSAGES + 1;
const EARLIER_PAYMENT_ID = 'pay_guarantee_earlier_subscription';
const UPGRADE_PAYMENT_ID = 'pay_guarantee_upgrade';
const TRIAL_ENDS_AT = new Date(INSIDE_GUARANTEE.getTime() + 10 * DAY_MS);
const OTHER_EVER_PAID_CHARGES = [
  ['a confirmed renewal', { asaasPaymentId: SECOND_PAYMENT_ID, paidAt: INSIDE_GUARANTEE }],
  ['a confirmed upgrade charge', { asaasPaymentId: UPGRADE_PAYMENT_ID, amount: 35.48, paidAt: INSIDE_GUARANTEE }],
  [
    'a refunded charge of an earlier subscription',
    { asaasPaymentId: EARLIER_PAYMENT_ID, status: REFUNDED, paidAt: new Date(BEFORE_PAYING.getTime() - 30 * DAY_MS) },
  ],
];
const ROWS_THAT_NEVER_PAID = [
  ['a FREE row', { tier: FREE }],
  [
    'a TRIALING row',
    { tier: DIAMOND, status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: TRIAL_ENDS_AT },
  ],
  ['a BETA row that never checked out', { tier: BETA }],
  ['an admin grant of PRO (no Asaas link, no billing terms)', { tier: PRO }],
];

describe('GET /trainer/platform-plan in api/routes/platform-plan-route.js: checkoutPending and guaranteeReason (platform-plan-service)', () => {
  let app;
  let trainerToken;

  const getPlan = () => app.inject({ method: 'GET', url: PLAN_URL, headers: { authorization: `Bearer ${trainerToken}` } });

  const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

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

  const seedAiMessages = async (count) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiMessageEvent.create({ data: { trainerId: TRAINER_ID, createdAt: INSIDE_GUARANTEE } });
    }
  };

  const guaranteeReason = async () => {
    const res = await getPlan();
    expect(res.statusCode).toBe(HTTP_OK);
    expect(res.json()).toHaveProperty(REASON_FIELD);
    return res.json()[REASON_FIELD];
  };

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer.ux@example.com', roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer.ux@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER] },
    });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    setBillingConfig({ enabled: true, betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('response schema', () => {
    it('should declare checkoutPending as a boolean', () => {
      expect(getPlatformPlanSchema.response[HTTP_OK].properties.checkoutPending).toMatchObject({ type: 'boolean' });
    });

    it(`should declare ${REASON_FIELD} as a nullable string listing every reason`, () => {
      const reason = getPlatformPlanSchema.response[HTTP_OK].properties[REASON_FIELD];

      expect(reason).toMatchObject({ type: 'string', nullable: true });
      expect(reason.enum).toEqual(expect.arrayContaining(Object.values(GUARANTEE_REASONS)));
    });

    it('should keep guarantee declared with eligible and endsAt only', () => {
      expect(Object.keys(getPlatformPlanSchema.response[HTTP_OK].properties.guarantee.properties).sort()).toEqual(GUARANTEE_KEYS);
    });
  });

  describe('checkoutPending', () => {
    it('should be true while the row has an open checkout', async () => {
      await seedSubscription(paidPlanRow({ tier: FREE, checkoutPendingSince: PAID_AT }));

      const res = await getPlan();

      expect(res.json().checkoutPending).toBe(true);
    });

    it('should be true for a BETA row whose deferred checkout is still unpaid', async () => {
      await seedSubscription(paidPlanRow({ tier: BETA, checkoutPendingSince: PAID_AT }));

      const res = await getPlan();

      expect(res.json().checkoutPending).toBe(true);
    });

    it('should be false for a paid plan whose checkout was confirmed', async () => {
      await seedPaidPlanWithFirstPayment();

      const res = await getPlan();

      expect(res.json().checkoutPending).toBe(false);
    });

    it('should be false for a trainer without a subscription row', async () => {
      const res = await getPlan();

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().checkoutPending).toBe(false);
    });
  });

  describe(`${REASON_FIELD} when the trainer never paid a charge`, () => {
    it('should be null for a trainer without a subscription row', async () => {
      await expect(guaranteeReason()).resolves.toBeNull();
    });

    it.each(ROWS_THAT_NEVER_PAID)('should be null for %s', async (_label, row) => {
      await seedSubscription(row);

      await expect(guaranteeReason()).resolves.toBeNull();
    });

    it('should be null while the checkout is open and its first charge unpaid', async () => {
      await seedSubscription(paidPlanRow({ tier: FREE, checkoutPendingSince: PAID_AT }));
      await seedPayment({ status: PENDING, paidAt: null });

      await expect(guaranteeReason()).resolves.toBeNull();
    });
  });

  describe(`${REASON_FIELD} for a paid plan`, () => {
    it('should be null while the guarantee is eligible', async () => {
      await seedPaidPlanWithFirstPayment();

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: true }, [REASON_FIELD]: null });
    });

    it('should be null with exactly the allowed iArnold actions and messages since paying', async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiActions(GUARANTEE_MAX_AI_ACTIONS);
      await seedAiMessages(GUARANTEE_MAX_AI_MESSAGES);

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: true }, [REASON_FIELD]: null });
    });

    it.each(OTHER_EVER_PAID_CHARGES)(`should be ${GUARANTEE_REASONS.OTHER_PAYMENT} when the row also has %s`, async (_label, payment) => {
      await seedPaidPlanWithFirstPayment();
      await seedPayment(payment);

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: false }, [REASON_FIELD]: GUARANTEE_REASONS.OTHER_PAYMENT });
    });

    it(`should be ${GUARANTEE_REASONS.WINDOW_ENDED} 8 days after paying`, async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: false }, [REASON_FIELD]: GUARANTEE_REASONS.WINDOW_ENDED });
    });

    it(`should be ${GUARANTEE_REASONS.AI_ACTIONS_EXCEEDED} after one iArnold action over the limit since paying`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiActions(ONE_OVER_THE_ACTIONS_LIMIT);

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: false }, [REASON_FIELD]: GUARANTEE_REASONS.AI_ACTIONS_EXCEEDED });
    });

    it(`should be ${GUARANTEE_REASONS.AI_MESSAGES_EXCEEDED} after one iArnold message over the limit since paying`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiMessages(ONE_OVER_THE_MESSAGES_LIMIT);

      const res = await getPlan();

      expect(res.json()).toMatchObject({ guarantee: { eligible: false }, [REASON_FIELD]: GUARANTEE_REASONS.AI_MESSAGES_EXCEEDED });
    });
  });

  describe(`${REASON_FIELD} order when several reasons apply`, () => {
    it(`should answer ${GUARANTEE_REASONS.OTHER_PAYMENT} before ${GUARANTEE_REASONS.WINDOW_ENDED}`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedPayment({ asaasPaymentId: SECOND_PAYMENT_ID, paidAt: INSIDE_GUARANTEE });
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      await expect(guaranteeReason()).resolves.toBe(GUARANTEE_REASONS.OTHER_PAYMENT);
    });

    it(`should answer ${GUARANTEE_REASONS.OTHER_PAYMENT} before the iArnold limits`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedPayment({ asaasPaymentId: SECOND_PAYMENT_ID, paidAt: INSIDE_GUARANTEE });
      await seedAiActions(ONE_OVER_THE_ACTIONS_LIMIT);
      await seedAiMessages(ONE_OVER_THE_MESSAGES_LIMIT);

      await expect(guaranteeReason()).resolves.toBe(GUARANTEE_REASONS.OTHER_PAYMENT);
    });

    it(`should answer ${GUARANTEE_REASONS.WINDOW_ENDED} before the iArnold limits`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiActions(ONE_OVER_THE_ACTIONS_LIMIT);
      await seedAiMessages(ONE_OVER_THE_MESSAGES_LIMIT);
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      await expect(guaranteeReason()).resolves.toBe(GUARANTEE_REASONS.WINDOW_ENDED);
    });

    it(`should answer ${GUARANTEE_REASONS.AI_ACTIONS_EXCEEDED} before ${GUARANTEE_REASONS.AI_MESSAGES_EXCEEDED}`, async () => {
      await seedPaidPlanWithFirstPayment();
      await seedAiActions(ONE_OVER_THE_ACTIONS_LIMIT);
      await seedAiMessages(ONE_OVER_THE_MESSAGES_LIMIT);

      await expect(guaranteeReason()).resolves.toBe(GUARANTEE_REASONS.AI_ACTIONS_EXCEEDED);
    });
  });

  describe('where the reason lives', () => {
    it('should keep guarantee exactly eligible and endsAt on GET /trainer/platform-plan when a reason applies', async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      const res = await getPlan();

      expect(Object.keys(res.json().guarantee).sort()).toEqual(GUARANTEE_KEYS);
    });

    it(`should not put ${REASON_FIELD} in /me.platformPlan (buildPlatformPlanForMe)`, async () => {
      await seedPaidPlanWithFirstPayment();
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      const platformPlan = await buildPlatformPlanForMe(prisma, TRAINER_ID);

      expect(platformPlan).not.toHaveProperty(REASON_FIELD);
    });
  });
});
