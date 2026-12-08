import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as planConstants from '../../src/constants/platform-plan.js';
import * as planService from '../../src/services/platform-plan-service.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER } = planConstants;
const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;

const MESSAGE_MODEL = 'aiMessageEvent';
const DAILY_MESSAGE_CAP = 30;
const TRIAL_ACTION_CAP = 20;
const TRIAL_ACTIONS_PER_STUDENT = 3;
const MANY_MESSAGES = 100;
const ENTRY_CALL = Object.freeze({ recordMessage: true });
const STUDENT_ID = 'student-message-1';
const AI_ACTION = 'update_exercise';
const BILLING_MONTH = '2026-12';
const DAILY_LIMIT_REFUSAL = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.status,
  error: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.code,
  messageCode: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.messageCode,
});
const TIME_ZONE_VARIABLE = 'TZ';
const INTERACTION_LOG_FLAG = 'AI_INTERACTION_LOG_ENABLED';
const PROCESS_TIME_ZONES = ['UTC', 'America/Sao_Paulo', 'Asia/Tokyo', 'America/Los_Angeles'];
const SCHEMA_PATH = new URL('../../prisma/schema.prisma', import.meta.url);

const LATE_EVENING_NOW = new Date('2026-12-06T02:30:00.000Z');
const LATE_EVENING_DAY_START = new Date('2026-12-05T03:00:00.000Z');
const EARLY_MORNING_NOW = new Date('2026-12-06T03:30:00.000Z');
const EARLY_MORNING_DAY_START = new Date('2026-12-06T03:00:00.000Z');
const DAY_BOUNDARIES = [
  ['23:30 in São Paulo', LATE_EVENING_NOW, LATE_EVENING_DAY_START],
  ['00:30 in São Paulo', EARLY_MORNING_NOW, EARLY_MORNING_DAY_START],
  ['exactly midnight in São Paulo', EARLY_MORNING_DAY_START, EARLY_MORNING_DAY_START],
];
const TRIAL_START = new Date('2026-12-01T15:00:00.000Z');
const TRIAL_END = new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS);

const TRIAL_SUBSCRIPTION = Object.freeze({ tier: TRIAL_TIER, status: TRIALING, trialEndsAt: TRIAL_END, createdAt: TRIAL_START });
const NOT_TRIALING_PLANS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE, trialEndsAt: null }],
  ['a BETA', { tier: BETA, status: ACTIVE, trialEndsAt: null }],
  ['a trainer who subscribed to PRO during the trial', { tier: PRO, status: ACTIVE, trialEndsAt: TRIAL_END, createdAt: TRIAL_START }],
  ['a PAST_DUE PRO', { tier: PRO, status: PAST_DUE, pastDueSince: new Date(LATE_EVENING_NOW.getTime() - DAY_MS) }],
];

// Extracts the body of one model from the Prisma schema source.
function prismaModelBlock(modelName) {
  const source = readFileSync(SCHEMA_PATH, 'utf8');
  const match = source.match(new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`));
  return match ? match[0] : '';
}

describe('platform-plan-service: iArnold message events recorded at the plan gate (assertCanUseAi)', () => {
  let world;
  let trainerId;
  let userId;

  const seedPlan = (subscription) => {
    ({ trainerId, userId } = seedTrainer(world, { key: 'a', subscription }));
    world.insert('account', { userId, verifiedAt: TRIAL_START });
  };

  const seedMessageEvents = (count, { at = LATE_EVENING_NOW, ofTrainer = trainerId } = {}) => {
    for (let index = 0; index < count; index += 1) world.insert(MESSAGE_MODEL, { trainerId: ofTrainer, createdAt: at });
  };

  const seedAiActions = (count, studentId = null) => {
    for (let index = 0; index < count; index += 1) {
      world.insert('aiUsageEvent', { trainerId, studentId, action: AI_ACTION, billingMonth: BILLING_MONTH });
    }
  };

  const messageEventsOf = (ofTrainer = trainerId) => world.rows(MESSAGE_MODEL, { trainerId: ofTrainer });

  const sendMessage = (studentId = null) => planService.assertCanUseAi(world.prisma, trainerId, studentId, ENTRY_CALL);

  const recheckForTool = (studentId = STUDENT_ID) => planService.assertCanUseAi(world.prisma, trainerId, studentId);

  beforeEach(() => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LATE_EVENING_NOW);
    world = createBillingWorld();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('AiMessageEvent model (prisma/schema.prisma)', () => {
    it('should declare the model mapped to the ai_message_events table', () => {
      expect(prismaModelBlock('AiMessageEvent')).toMatch(/@@map\("ai_message_events"\)/);
    });

    it('should index the events by trainer and creation instant', () => {
      expect(prismaModelBlock('AiMessageEvent')).toMatch(/@@index\(\[trainerId, createdAt\]\)/);
    });

    it('should delete the events with their trainer', () => {
      expect(prismaModelBlock('AiMessageEvent')).toMatch(/trainer\s+Trainer\s+@relation\([^)]*onDelete: Cascade/);
    });

    it('should store the creation instant as timestamptz defaulting to now', () => {
      const createdAtLine = prismaModelBlock('AiMessageEvent').split('\n').find((line) => line.trim().startsWith('createdAt'));

      expect(createdAtLine).toMatch(/@default\(now\(\)\)/);
      expect(createdAtLine).toMatch(/@db\.Timestamptz\(6\)/);
    });
  });

  describe('the entry call of a turn while TRIALING', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it('should record one message event of the trainer', async () => {
      await sendMessage();

      expect(messageEventsOf()).toHaveLength(1);
    });

    it('should record the event at the current instant', async () => {
      await sendMessage();

      expect(messageEventsOf()[0].createdAt).toEqual(LATE_EVENING_NOW);
    });

    it('should record one event per call', async () => {
      await sendMessage();
      await sendMessage();
      await sendMessage(STUDENT_ID);

      expect(messageEventsOf()).toHaveLength(3);
    });

    it('should allow the 30th message of the day', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP - 1);

      await expect(sendMessage()).resolves.toBeUndefined();
    });

    it('should refuse the 31st message of the day with 403 AI_TRIAL_DAILY_LIMIT / platformPlan.aiTrialDailyLimit', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP);

      await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should report the daily cap in the refusal details', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP);

      const rejection = await sendMessage().catch((error) => error);

      expect(rejection.details).toMatchObject({ cap: DAILY_MESSAGE_CAP });
    });

    it('should answer 30 messages in a row and refuse the 31st', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) await sendMessage();

      await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should record the refused attempt too', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP);

      await sendMessage().catch(() => {});

      expect(messageEventsOf()).toHaveLength(DAILY_MESSAGE_CAP + 1);
    });

    it('should record every further refused attempt', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP);

      await sendMessage().catch(() => {});
      await sendMessage().catch(() => {});

      expect(messageEventsOf()).toHaveLength(DAILY_MESSAGE_CAP + 2);
    });

    it('should record the event before counting the messages of the day', async () => {
      const createSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'create');
      const countSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'count');

      await sendMessage();

      expect(createSpy).toHaveBeenCalledTimes(1);
      expect(countSpy).toHaveBeenCalledTimes(1);
      expect(createSpy.mock.invocationCallOrder[0]).toBeLessThan(countSpy.mock.invocationCallOrder[0]);
    });

    it('should not count the messages of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: TRIAL_SUBSCRIPTION });
      seedMessageEvents(DAILY_MESSAGE_CAP, { ofTrainer: other.trainerId });

      await expect(sendMessage()).resolves.toBeUndefined();
    });

    it('should not record the message on another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: TRIAL_SUBSCRIPTION });

      await sendMessage();

      expect(messageEventsOf(other.trainerId)).toHaveLength(0);
    });

    it('should not count the messages sent before the São Paulo midnight', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP, { at: new Date(LATE_EVENING_DAY_START.getTime() - 1) });

      await expect(sendMessage()).resolves.toBeUndefined();
    });

    it('should count a message sent at the very first instant of the São Paulo day', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP - 1);
      seedMessageEvents(1, { at: LATE_EVENING_DAY_START });

      await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should not read the interaction log for the cap', async () => {
      const logCountSpy = vi.spyOn(world.prisma.aiInteractionLog, 'count');

      await sendMessage();

      expect(logCountSpy).not.toHaveBeenCalled();
    });

    it('should allow the message when the interaction log already holds 30 turns today but no message events', async () => {
      for (let index = 0; index < DAILY_MESSAGE_CAP; index += 1) {
        world.insert('aiInteractionLog', { trainerId, action: 'chat', status: 'success', userMessage: `m${index}`, createdAt: LATE_EVENING_NOW });
      }

      await expect(sendMessage()).resolves.toBeUndefined();
    });

    it.each(['false', 'true'])('should refuse the 31st message whatever AI_INTERACTION_LOG_ENABLED is (%s)', async (flag) => {
      vi.stubEnv(INTERACTION_LOG_FLAG, flag);
      seedMessageEvents(DAILY_MESSAGE_CAP);

      await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should record the message with AI_INTERACTION_LOG_ENABLED off', async () => {
      vi.stubEnv(INTERACTION_LOG_FLAG, 'false');

      await sendMessage();

      expect(messageEventsOf()).toHaveLength(1);
    });
  });

  describe('the count of the São Paulo day while TRIALING', () => {
    let countSpy;

    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
      countSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'count');
    });

    it.each(DAY_BOUNDARIES)('should count the events created since the start of the local day when it is %s', async (_label, now, dayStart) => {
      vi.setSystemTime(now);

      await sendMessage();

      expect(countSpy.mock.calls.map(([args]) => args)).toEqual([{ where: { trainerId, createdAt: { gte: dayStart } } }]);
    });

    it.each(PROCESS_TIME_ZONES)('should use the São Paulo day whatever the process time zone is (%s)', async (timeZone) => {
      vi.stubEnv(TIME_ZONE_VARIABLE, timeZone);

      await sendMessage();

      expect(countSpy.mock.calls.map(([args]) => args)).toEqual([{ where: { trainerId, createdAt: { gte: LATE_EVENING_DAY_START } } }]);
    });
  });

  describe('two messages sent at the same time while TRIALING with 29 messages today', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
      seedMessageEvents(DAILY_MESSAGE_CAP - 1);
    });

    it('should record both attempts', async () => {
      await Promise.allSettled([sendMessage(), sendMessage()]);

      expect(messageEventsOf()).toHaveLength(DAILY_MESSAGE_CAP + 1);
    });

    it('should let at most one of them through', async () => {
      const results = await Promise.allSettled([sendMessage(), sendMessage()]);

      expect(results.filter((result) => result.status === 'fulfilled').length).toBeLessThanOrEqual(1);
    });

    it('should refuse the one it does not let through with AI_TRIAL_DAILY_LIMIT', async () => {
      const results = await Promise.allSettled([sendMessage(), sendMessage()]);

      for (const result of results.filter((entry) => entry.status === 'rejected')) {
        expect(result.reason).toMatchObject(DAILY_LIMIT_REFUSAL);
      }
      expect(results.some((result) => result.status === 'rejected')).toBe(true);
    });

    it('should never let more than 30 messages of the day through when five arrive together', async () => {
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => sendMessage()));

      expect(results.filter((result) => result.status === 'fulfilled').length).toBeLessThanOrEqual(1);
      expect(messageEventsOf()).toHaveLength(DAILY_MESSAGE_CAP - 1 + 5);
    });
  });

  describe('the re-check of a write tool aimed at another student (no recordMessage flag)', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it('should not record a message event', async () => {
      await recheckForTool();

      expect(messageEventsOf()).toHaveLength(0);
    });

    it('should not record a message event when recordMessage is false', async () => {
      await planService.assertCanUseAi(world.prisma, trainerId, STUDENT_ID, { recordMessage: false });

      expect(messageEventsOf()).toHaveLength(0);
    });

    it('should let the tool of the 30th message of the day run', async () => {
      seedMessageEvents(DAILY_MESSAGE_CAP - 1);
      await sendMessage();

      await expect(recheckForTool()).resolves.toBeUndefined();
    });

    it('should record exactly one event for a turn made of the entry call and a tool re-check', async () => {
      await sendMessage();
      await recheckForTool();

      expect(messageEventsOf()).toHaveLength(1);
    });

    it('should keep refusing a student over the trial allowance', async () => {
      seedStudent(world, trainerId, STUDENT_ID);
      seedAiActions(TRIAL_ACTIONS_PER_STUDENT, STUDENT_ID);

      await expect(recheckForTool()).rejects.toMatchObject({
        httpStatus: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.status,
        messageCode: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.messageCode,
      });
    });
  });

  describe('a message refused by the plan before the daily cap', () => {
    it('should not record a message for a FREE trainer refused with AI_NOT_AVAILABLE', async () => {
      seedPlan({ tier: FREE, status: ACTIVE });

      await expect(sendMessage()).rejects.toMatchObject({ error: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.code });
      expect(messageEventsOf()).toHaveLength(0);
    });

    it('should not record a message for a trainer without a subscription row', async () => {
      seedPlan(null);

      await sendMessage().catch(() => {});

      expect(messageEventsOf()).toHaveLength(0);
    });

    it('should not record a message refused because the trial action cap was used up', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);
      seedAiActions(TRIAL_ACTION_CAP);

      await expect(sendMessage()).rejects.toMatchObject({ error: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.code });
      expect(messageEventsOf()).toHaveLength(0);
    });

    it('should not record a message refused because the student used up the trial allowance', async () => {
      seedPlan(TRIAL_SUBSCRIPTION);
      seedStudent(world, trainerId, STUDENT_ID);
      seedAiActions(TRIAL_ACTIONS_PER_STUDENT, STUDENT_ID);

      await expect(sendMessage(STUDENT_ID)).rejects.toMatchObject({ error: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.code });
      expect(messageEventsOf()).toHaveLength(0);
    });
  });

  describe.each(NOT_TRIALING_PLANS)('the entry call of a turn for %s', (_label, subscription) => {
    beforeEach(() => {
      seedPlan(subscription);
      seedMessageEvents(MANY_MESSAGES);
    });

    it('should record the message', async () => {
      await sendMessage();

      expect(messageEventsOf()).toHaveLength(MANY_MESSAGES + 1);
    });

    it('should allow the message after many messages today', async () => {
      await expect(sendMessage()).resolves.toBeUndefined();
    });

    it('should not count the messages of the day', async () => {
      const countSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'count');

      await sendMessage();

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('the entry call of a turn with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      seedPlan({ tier: BETA, status: ACTIVE, trialEndsAt: null });
      seedMessageEvents(MANY_MESSAGES);
    });

    it('should record the message and allow it', async () => {
      await expect(sendMessage()).resolves.toBeUndefined();
      expect(messageEventsOf()).toHaveLength(MANY_MESSAGES + 1);
    });
  });
});
