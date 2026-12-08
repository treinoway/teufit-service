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
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { streamOf, textResponse } from '../helpers/ai-engine-fixtures.js';

const { FREE, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;

const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const TRAINER_ID = '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed';
const TRAINER_EMAIL = 'trainer@example.com';
const CHAT_URL = '/trainer/ai/chat';
const STREAM_URL = '/trainer/ai/chat/stream';
const CHAT_ENDPOINTS = [
  ['POST /trainer/ai/chat', CHAT_URL],
  ['POST /trainer/ai/chat/stream', STREAM_URL],
];
const MODELS = [
  'user',
  'account',
  'trainer',
  'platformSubscription',
  'trainerStudent',
  'aiUsageEvent',
  'aiMessageEvent',
  'aiInteractionLog',
  'aiConversation',
  'aiMessage',
  'aiTokenUsage',
];

const DAILY_MESSAGE_CAP = 30;
const FORBIDDEN = 403;
const DAILY_LIMIT_ERROR_CODE = 'AI_TRIAL_DAILY_LIMIT';
const DAILY_LIMIT_MESSAGE_CODE = 'platformPlan.aiTrialDailyLimit';
const DAILY_LIMIT_PT_BR =
  'Você atingiu o limite de 30 mensagens por dia do iArnold no período de teste. Volte amanhã ou assine um plano.';
const DAILY_LIMIT_EN_US =
  'You have reached the limit of 30 iArnold messages per day during the free trial. Come back tomorrow or subscribe to a plan.';
const LANGUAGE_HEADER = 'app-language';
const EN_US = 'en-US';
const JSON_CONTENT_TYPE = 'application/json';
const MESSAGE = 'Como montar um treino de pernas?';
const REPLY = 'Comece pelo agachamento.';
const TIME_ZONE_VARIABLE = 'TZ';

const LATE_EVENING_NOW = new Date('2026-12-06T02:30:00.000Z');
const LATE_EVENING_DAY_START = new Date('2026-12-05T03:00:00.000Z');
const EARLY_MORNING_NOW = new Date('2026-12-06T03:30:00.000Z');
const EARLY_MORNING_DAY_START = new Date('2026-12-06T03:00:00.000Z');
const TRIAL_START = new Date('2026-12-01T15:00:00.000Z');

const UNLIMITED_PLANS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE }],
  ['a BETA', { tier: BETA, status: ACTIVE }],
];

// Builds the injected LLM provider double: every model call answers the same plain text.
function createProvider() {
  return { chat: vi.fn(), chatStream: vi.fn(), buildToolResultMessages: vi.fn() };
}

// Lets the fire-and-forget interaction log write of a finished turn reach the in-memory database.
function flushInteractionLog() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('ai-route: daily iArnold message cap of the free trial', () => {
  const provider = createProvider();
  let app;
  let trainerToken;
  let countSpy;

  const post = (url, headers = {}) =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${trainerToken}`, ...headers }, payload: { message: MESSAGE } });

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedTrial = () =>
    seedSubscription({ tier: TRIAL_TIER, status: TRIALING, trialEndsAt: new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS) });

  const seedMessages = async (count, at) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiMessageEvent.create({ data: { trainerId: TRAINER_ID, createdAt: at } });
    }
  };

  const modelCalls = () => provider.chat.mock.calls.length + provider.chatStream.mock.calls.length;

  beforeAll(async () => {
    app = await setupApp({ logger: false, llmProvider: provider });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LATE_EVENING_NOW);
    trainerToken = app.jwt.sign({ sub: USER_ID, email: TRAINER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: TRAINER_EMAIL, firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER], createdAt: TRIAL_START },
    });
    await prisma.account.create({ data: { userId: USER_ID, verifiedAt: TRIAL_START } });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    enableBilling({ betaEndDate: BETA_END_DATE });
    provider.chat.mockResolvedValue(textResponse(REPLY));
    provider.chatStream.mockImplementation(streamOf(textResponse(REPLY)));
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(async () => {
    await flushInteractionLog();
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe.each(CHAT_ENDPOINTS)('%s for a trainer on trial who already sent 30 messages today', (_label, url) => {
    beforeEach(async () => {
      await seedTrial();
      await seedMessages(DAILY_MESSAGE_CAP, LATE_EVENING_DAY_START);
    });

    it('should answer 403', async () => {
      const res = await post(url);

      expect(res.statusCode).toBe(FORBIDDEN);
    });

    it('should answer the unified error contract with AI_TRIAL_DAILY_LIMIT / platformPlan.aiTrialDailyLimit', async () => {
      const res = await post(url);

      expect(res.json()).toMatchObject({
        error: DAILY_LIMIT_ERROR_CODE,
        messageCode: DAILY_LIMIT_MESSAGE_CODE,
        message: expect.any(String),
      });
      expect(res.json()).toHaveProperty('details');
    });

    it('should answer JSON, never an SSE stream', async () => {
      const res = await post(url);

      expect(res.headers['content-type']).toContain(JSON_CONTENT_TYPE);
    });

    it('should translate the message to Portuguese by default', async () => {
      const res = await post(url);

      expect(res.json().message).toBe(DAILY_LIMIT_PT_BR);
    });

    it('should translate the message to English for app-language en-US', async () => {
      const res = await post(url, { [LANGUAGE_HEADER]: EN_US });

      expect(res.json().message).toBe(DAILY_LIMIT_EN_US);
    });

    it('should not call the model', async () => {
      await post(url);

      expect(modelCalls()).toBe(0);
    });

    it('should not create a conversation or save the message', async () => {
      await post(url);

      expect(await prisma.aiConversation.count()).toBe(0);
      expect(await prisma.aiMessage.count()).toBe(0);
    });
  });

  describe('POST /trainer/ai/chat for a trainer on trial below the daily cap', () => {
    beforeEach(async () => {
      await seedTrial();
    });

    it('should answer 200 to the 30th message of the day', async () => {
      await seedMessages(DAILY_MESSAGE_CAP - 1, LATE_EVENING_DAY_START);

      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ message: REPLY, actionsExecuted: [] });
    });

    it('should answer 200 at 23:30 when the 30 messages were sent before the São Paulo midnight of that day', async () => {
      await seedMessages(DAILY_MESSAGE_CAP, new Date(LATE_EVENING_DAY_START.getTime() - 1));

      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(200);
    });

    it('should answer 200 at 00:30 when the 30 messages were sent before the São Paulo midnight, the same UTC day', async () => {
      vi.setSystemTime(EARLY_MORNING_NOW);
      await seedMessages(DAILY_MESSAGE_CAP, new Date(EARLY_MORNING_DAY_START.getTime() - 1));

      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(200);
    });

    it('should answer 403 platformPlan.aiTrialDailyLimit at 00:30 when the 30 messages were sent after the São Paulo midnight', async () => {
      vi.setSystemTime(EARLY_MORNING_NOW);
      await seedMessages(DAILY_MESSAGE_CAP, EARLY_MORNING_DAY_START);

      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(res.json().messageCode).toBe(DAILY_LIMIT_MESSAGE_CODE);
    });
  });

  describe.each(UNLIMITED_PLANS)('POST /trainer/ai/chat for %s trainer after more than 30 messages today', (_label, subscription) => {
    beforeEach(async () => {
      await seedSubscription(subscription);
      await seedMessages(DAILY_MESSAGE_CAP + 1, LATE_EVENING_DAY_START);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should answer 200', async () => {
      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(200);
    });

    it('should not count the message events', async () => {
      await post(CHAT_URL);

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe.each(CHAT_ENDPOINTS)('%s for a FREE trainer after more than 30 messages today', (_label, url) => {
    beforeEach(async () => {
      await seedSubscription({ tier: FREE, status: ACTIVE });
      await seedMessages(DAILY_MESSAGE_CAP + 1, LATE_EVENING_DAY_START);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should keep answering 403 AI_NOT_AVAILABLE', async () => {
      const res = await post(url);

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(res.json()).toMatchObject({
        error: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.code,
        messageCode: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.messageCode,
      });
    });

    it('should not count the message events', async () => {
      await post(url);

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('POST /trainer/ai/chat with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      await seedSubscription({ tier: BETA, status: ACTIVE });
      await seedMessages(DAILY_MESSAGE_CAP + 1, LATE_EVENING_DAY_START);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should answer 200 to the BETA trainer', async () => {
      const res = await post(CHAT_URL);

      expect(res.statusCode).toBe(200);
    });

    it('should not count the message events', async () => {
      await post(CHAT_URL);

      expect(countSpy).not.toHaveBeenCalled();
    });
  });
});
