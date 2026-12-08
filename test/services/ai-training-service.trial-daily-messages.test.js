import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});

import { prisma } from '../../src/db.js';
import { AppError } from '../../src/errors/app-error.js';
import { processAiChat, processAiChatStream } from '../../src/services/ai-training-service.js';
import { Roles } from '../../src/constants/roles.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { drain, streamOf, textResponse } from '../helpers/ai-engine-fixtures.js';

const { FREE, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;

const USER_ID = 'user-trainer-daily';
const TRAINER_ID = 'trainer-daily';
const OTHER_TRAINER_ID = 'trainer-other';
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
const TRIAL_ACTION_CAP = 20;
const DAILY_LIMIT_REFUSAL = Object.freeze({
  httpStatus: 403,
  error: 'AI_TRIAL_DAILY_LIMIT',
  messageCode: 'platformPlan.aiTrialDailyLimit',
});
const PLAN_REFUSAL_MESSAGE_CODES = ['platformPlan.aiTrialDailyLimit', PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.messageCode];
const MESSAGE = 'Como montar um treino de pernas?';
const REPLY = 'Comece pelo agachamento.';
const AI_ACTION = 'update_exercise';
const BILLING_MONTH = '2026-12';
const INTERACTION_LOG_FLAG = 'AI_INTERACTION_LOG_ENABLED';
const TIME_ZONE_VARIABLE = 'TZ';

const NOW = new Date('2026-12-06T15:00:00.000Z');
const DAY_START = new Date('2026-12-06T03:00:00.000Z');
const LAST_INSTANT_OF_YESTERDAY = new Date(DAY_START.getTime() - 1);
const TOMORROW = new Date(NOW.getTime() + DAY_MS);
const TRIAL_START = new Date('2026-12-01T15:00:00.000Z');

const TRIAL_SUBSCRIPTION = Object.freeze({
  tier: TRIAL_TIER,
  status: TRIALING,
  trialEndsAt: new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS),
});
const UNLIMITED_PLANS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE }],
  ['a BETA', { tier: BETA, status: ACTIVE }],
];

// Lets the fire-and-forget interaction log write of a finished turn reach the in-memory database.
function flushInteractionLog() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('ai-training-service: daily iArnold message cap of the free trial', () => {
  let provider;
  let countSpy;

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const seedMessages = async (count, { at = NOW, trainerId = TRAINER_ID } = {}) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiMessageEvent.create({ data: { trainerId, createdAt: at } });
    }
  };

  const seedAiActions = async (count) => {
    for (let index = 0; index < count; index += 1) {
      await prisma.aiUsageEvent.create({ data: { trainerId: TRAINER_ID, studentId: null, action: AI_ACTION, billingMonth: BILLING_MONTH } });
    }
  };

  const chat = () => processAiChat(USER_ID, { message: MESSAGE }, { provider });

  const stream = () => processAiChatStream(USER_ID, { message: MESSAGE }, { provider });

  const answerTurns = async (count) => {
    for (let index = 0; index < count; index += 1) {
      await chat();
      await flushInteractionLog();
    }
  };

  const loggedToday = () => prisma.aiMessageEvent.count({ where: { trainerId: TRAINER_ID, createdAt: { gte: DAY_START } } });

  beforeEach(async () => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.stubEnv(INTERACTION_LOG_FLAG, 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer.daily@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER], createdAt: TRIAL_START },
    });
    await prisma.account.create({ data: { userId: USER_ID, verifiedAt: TRIAL_START } });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    enableBilling({ betaEndDate: BETA_END_DATE });
    provider = {
      chat: vi.fn().mockResolvedValue(textResponse(REPLY)),
      chatStream: vi.fn(streamOf(textResponse(REPLY))),
      buildToolResultMessages: vi.fn(),
    };
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(async () => {
    await flushInteractionLog();
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('processAiChat while TRIALING', () => {
    beforeEach(async () => {
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should answer the 30th message of the day', async () => {
      await seedMessages(DAILY_MESSAGE_CAP - 1);

      await expect(chat()).resolves.toMatchObject({ message: REPLY, actionsExecuted: [] });
    });

    it('should refuse the 31st plain chat message of the day with 403 AI_TRIAL_DAILY_LIMIT', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should refuse with an AppError', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      const rejection = await chat().catch((error) => error);

      expect(rejection).toBeInstanceOf(AppError);
    });

    it('should not call the model for a refused message', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await chat().catch(() => {});

      expect(provider.chat).not.toHaveBeenCalled();
      expect(provider.chatStream).not.toHaveBeenCalled();
    });

    it('should not create a conversation for a refused message', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await chat().catch(() => {});

      expect(await prisma.aiConversation.count()).toBe(0);
    });

    it('should not save the refused message', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await chat().catch(() => {});

      expect(await prisma.aiMessage.count()).toBe(0);
    });

    it('should record a refused message as a message of the day', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await chat().catch(() => {});
      await flushInteractionLog();

      expect(await loggedToday()).toBe(DAILY_MESSAGE_CAP + 1);
    });

    it('should not count the messages of yesterday', async () => {
      await seedMessages(DAILY_MESSAGE_CAP, { at: LAST_INSTANT_OF_YESTERDAY });

      await expect(chat()).resolves.toMatchObject({ message: REPLY });
    });

    it('should not count the messages of another trainer', async () => {
      await seedMessages(DAILY_MESSAGE_CAP, { trainerId: OTHER_TRAINER_ID });

      await expect(chat()).resolves.toMatchObject({ message: REPLY });
    });

    it('should record one message event per answered message', async () => {
      await answerTurns(3);

      expect(await loggedToday()).toBe(3);
    });

    it('should answer 30 messages in a row and refuse the 31st', async () => {
      await answerTurns(DAILY_MESSAGE_CAP);

      await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
      expect(provider.chat).toHaveBeenCalledTimes(DAILY_MESSAGE_CAP);
    });

    it('should answer again on the next day after the cap was reached', async () => {
      await answerTurns(DAILY_MESSAGE_CAP);
      vi.setSystemTime(TOMORROW);

      await expect(chat()).resolves.toMatchObject({ message: REPLY });
    });

    it('should refuse with one of the plan 403 codes when the trial action cap and the daily message cap are both reached', async () => {
      await seedAiActions(TRIAL_ACTION_CAP);
      await seedMessages(DAILY_MESSAGE_CAP);

      const rejection = await chat().catch((error) => error);

      expect(rejection).toMatchObject({ httpStatus: 403 });
      expect(PLAN_REFUSAL_MESSAGE_CODES).toContain(rejection.messageCode);
      expect(provider.chat).not.toHaveBeenCalled();
    });
  });

  describe('processAiChatStream while TRIALING', () => {
    beforeEach(async () => {
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should finish the 30th message of the day with a done event', async () => {
      await seedMessages(DAILY_MESSAGE_CAP - 1);

      const events = await drain(stream());

      expect(events.at(-1)).toMatchObject({ event: 'done', data: { message: REPLY } });
    });

    it('should refuse the 31st message before yielding any event, so the route still answers a JSON 403', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await expect(stream().next()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should not call the model for a refused message', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await drain(stream()).catch(() => {});

      expect(provider.chatStream).not.toHaveBeenCalled();
      expect(provider.chat).not.toHaveBeenCalled();
    });

    it('should not create a conversation or save the refused message', async () => {
      await seedMessages(DAILY_MESSAGE_CAP);

      await drain(stream()).catch(() => {});

      expect(await prisma.aiConversation.count()).toBe(0);
      expect(await prisma.aiMessage.count()).toBe(0);
    });

    it('should refuse the 31st message after 30 turns answered by either endpoint', async () => {
      await answerTurns(DAILY_MESSAGE_CAP / 2);
      for (let index = 0; index < DAILY_MESSAGE_CAP / 2; index += 1) {
        await drain(stream());
        await flushInteractionLog();
      }

      await expect(stream().next()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });
  });

  describe.each(UNLIMITED_PLANS)('for %s trainer', (_label, subscription) => {
    beforeEach(async () => {
      await seedSubscription(subscription);
      await seedMessages(DAILY_MESSAGE_CAP + 1);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should answer a chat message after more than 30 messages today', async () => {
      await expect(chat()).resolves.toMatchObject({ message: REPLY });
    });

    it('should answer a streamed message after more than 30 messages today', async () => {
      const events = await drain(stream());

      expect(events.at(-1)).toMatchObject({ event: 'done', data: { message: REPLY } });
    });

    it('should not count the message events', async () => {
      await chat();

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('for a FREE trainer', () => {
    beforeEach(async () => {
      await seedSubscription({ tier: FREE, status: ACTIVE });
      await seedMessages(DAILY_MESSAGE_CAP + 1);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should keep refusing with AI_NOT_AVAILABLE', async () => {
      await expect(chat()).rejects.toMatchObject({
        httpStatus: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.status,
        error: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.code,
        messageCode: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.messageCode,
      });
    });

    it('should not count the message events', async () => {
      await chat().catch(() => {});

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(async () => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      await seedSubscription({ tier: BETA, status: ACTIVE });
      await seedMessages(DAILY_MESSAGE_CAP + 1);
      countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');
    });

    it('should answer the BETA trainer after more than 30 messages today', async () => {
      await expect(chat()).resolves.toMatchObject({ message: REPLY });
    });

    it('should not count the message events', async () => {
      await chat();

      expect(countSpy).not.toHaveBeenCalled();
    });
  });
});
