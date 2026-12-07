import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});

import { prisma } from '../../src/db.js';
import { processAiChat, processAiChatStream } from '../../src/services/ai-training-service.js';
import { Roles } from '../../src/constants/roles.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { drain, streamOf, textResponse } from '../helpers/ai-engine-fixtures.js';

const { FREE, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;

const USER_ID = 'user-trainer-events';
const TRAINER_ID = 'trainer-events';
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
const DAILY_LIMIT_REFUSAL = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.status,
  error: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.code,
  messageCode: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.messageCode,
});
const MESSAGE = 'Como montar um treino de pernas?';
const REPLY = 'Comece pelo agachamento.';
const PARTIAL_REPLY = 'Comece';
const MAX_TOKENS_STOP = 'max_tokens';
const TEXT_DELTA_EVENT = 'text_delta';
const INTERACTION_LOG_FLAG = 'AI_INTERACTION_LOG_ENABLED';
const TIME_ZONE_VARIABLE = 'TZ';

const NOW = new Date('2026-12-06T15:00:00.000Z');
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

// Builds a model failure that is not retried (a 4xx), so the turn fails at once.
function upstreamFailure() {
  return Object.assign(new Error('upstream refused'), { status: 400 });
}

describe('ai-training-service: one iArnold message event per trainer message, whatever the turn ends with', () => {
  let provider;

  const seedSubscription = (data) => prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });

  const messageEvents = () => prisma.aiMessageEvent.count({ where: { trainerId: TRAINER_ID } });

  const chat = () => processAiChat(USER_ID, { message: MESSAGE }, { provider });

  const stream = () => processAiChatStream(USER_ID, { message: MESSAGE }, { provider });

  const stopStreamAfterFirstText = async () => {
    for await (const event of stream()) {
      if (event.event === TEXT_DELTA_EVENT) break;
    }
  };

  const failingStream = async function* () {
    yield { type: 'text_delta', content: PARTIAL_REPLY };
    throw upstreamFailure();
  };

  beforeEach(async () => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.stubEnv(INTERACTION_LOG_FLAG, 'true');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.user.create({
      data: { id: USER_ID, email: 'trainer.events@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER], createdAt: TRIAL_START },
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
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(async () => {
    await flushInteractionLog();
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('while TRIALING', () => {
    beforeEach(async () => {
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should record one event per answered message', async () => {
      await chat();
      await chat();
      await drain(stream());

      expect(await messageEvents()).toBe(3);
    });

    it('should record the event before the model is called', async () => {
      let eventsWhenModelCalled = null;
      provider.chat.mockImplementation(async () => {
        eventsWhenModelCalled = await messageEvents();
        return textResponse(REPLY);
      });

      await chat();

      expect(eventsWhenModelCalled).toBe(1);
    });

    it('should record the message when the model call fails', async () => {
      provider.chat.mockRejectedValue(upstreamFailure());

      await chat().catch(() => {});

      expect(await messageEvents()).toBe(1);
    });

    it('should record the message when the answer hits max_tokens', async () => {
      provider.chat.mockResolvedValue(textResponse(PARTIAL_REPLY, { stopReason: MAX_TOKENS_STOP }));

      await expect(chat()).rejects.toBeDefined();
      expect(await messageEvents()).toBe(1);
    });

    it('should record the message when the stream fails after a partial answer', async () => {
      provider.chatStream.mockImplementation(failingStream);

      await drain(stream()).catch(() => {});

      expect(await messageEvents()).toBe(1);
    });

    it('should record the message when the client stops reading the stream', async () => {
      await stopStreamAfterFirstText();

      expect(await messageEvents()).toBe(1);
    });

    it('should refuse the 31st message after 30 turns that failed at the model, without calling the model again', async () => {
      provider.chat.mockRejectedValue(upstreamFailure());
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await chat().catch(() => {});

      await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
      expect(provider.chat).toHaveBeenCalledTimes(DAILY_MESSAGE_CAP);
    });

    it('should refuse the 31st message after 30 streams the client stopped reading', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await stopStreamAfterFirstText();

      await expect(stream().next()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should refuse the 31st message after 30 turns that hit max_tokens', async () => {
      provider.chat.mockResolvedValue(textResponse(PARTIAL_REPLY, { stopReason: MAX_TOKENS_STOP }));
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await chat().catch(() => {});

      await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should record the refused 31st message', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await chat();

      await chat().catch(() => {});

      expect(await messageEvents()).toBe(DAILY_MESSAGE_CAP + 1);
    });

    it('should not call the model for the refused 31st message', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await chat();

      await chat().catch(() => {});

      expect(provider.chat).toHaveBeenCalledTimes(DAILY_MESSAGE_CAP);
    });
  });

  describe('while TRIALING with AI_INTERACTION_LOG_ENABLED off', () => {
    beforeEach(async () => {
      vi.stubEnv(INTERACTION_LOG_FLAG, 'false');
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should answer 30 messages in a row and refuse the 31st', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) {
        await chat();
        await flushInteractionLog();
      }

      await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should record the message events while writing no interaction log', async () => {
      await chat();
      await flushInteractionLog();

      expect(await messageEvents()).toBe(1);
      expect(await prisma.aiInteractionLog.count()).toBe(0);
    });
  });

  describe.each(UNLIMITED_PLANS)('for %s trainer', (_label, subscription) => {
    beforeEach(async () => {
      await seedSubscription(subscription);
    });

    it('should record one event per message', async () => {
      await chat();
      await drain(stream());

      expect(await messageEvents()).toBe(2);
    });

    it('should record the message when the model call fails', async () => {
      provider.chat.mockRejectedValue(upstreamFailure());

      await chat().catch(() => {});

      expect(await messageEvents()).toBe(1);
    });

    it('should answer after more than 30 messages today without counting them', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP + 1; index += 1) {
        await prisma.aiMessageEvent.create({ data: { trainerId: TRAINER_ID } });
      }
      const countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');

      await expect(chat()).resolves.toMatchObject({ message: REPLY });
      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('for a FREE trainer', () => {
    beforeEach(async () => {
      await seedSubscription({ tier: FREE, status: ACTIVE });
    });

    it('should not record a message refused with AI_NOT_AVAILABLE', async () => {
      await expect(chat()).rejects.toMatchObject({ error: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.code });
      expect(await messageEvents()).toBe(0);
    });
  });
});
