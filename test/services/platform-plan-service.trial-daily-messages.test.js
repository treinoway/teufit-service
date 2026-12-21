import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import * as planConstants from '../../src/constants/platform-plan.js';
import * as planService from '../../src/services/platform-plan-service.js';
import { AppError } from '../../src/errors/app-error.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  BETA_END_DATE,
  DAY_MS,
  HOUR_MS,
  TRIAL_DAYS,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TRIAL_TIER } = planConstants;
const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;

const DAILY_MESSAGE_CAP = 30;
const DAILY_LIMIT_REFUSAL = Object.freeze({
  httpStatus: 403,
  error: 'AI_TRIAL_DAILY_LIMIT',
  messageCode: 'platformPlan.aiTrialDailyLimit',
});
const MINUTE_MS = 60 * 1000;

const LATE_EVENING_NOW = new Date('2026-12-06T02:30:00.000Z');
const LATE_EVENING_DAY_START = new Date('2026-12-05T03:00:00.000Z');
const EARLY_MORNING_NOW = new Date('2026-12-06T03:30:00.000Z');
const EARLY_MORNING_DAY_START = new Date('2026-12-06T03:00:00.000Z');
const LAST_INSTANT_OF_PREVIOUS_DAY = new Date(EARLY_MORNING_DAY_START.getTime() - 1);
const SAME_LOCAL_DAY_BUT_PREVIOUS_UTC_DAY = new Date('2026-12-05T20:00:00.000Z');
const TRIAL_START = new Date('2026-12-01T15:00:00.000Z');
const TRIAL_END = new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS);
const DAY_BOUNDARIES = [
  ['23:30 in São Paulo', LATE_EVENING_NOW, LATE_EVENING_DAY_START],
  ['00:30 in São Paulo', EARLY_MORNING_NOW, EARLY_MORNING_DAY_START],
  ['exactly midnight in São Paulo', EARLY_MORNING_DAY_START, EARLY_MORNING_DAY_START],
];
const PROCESS_TIME_ZONES = ['UTC', 'America/Sao_Paulo', 'Asia/Tokyo', 'America/Los_Angeles'];
const TIME_ZONE_VARIABLE = 'TZ';

const MESSAGE_MODEL = 'aiMessageEvent';

const TRIAL_SUBSCRIPTION = Object.freeze({ tier: TRIAL_TIER, status: TRIALING, trialEndsAt: TRIAL_END, createdAt: TRIAL_START });
const NOT_TRIALING_PLANS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE, trialEndsAt: null }],
  ['a BETA', { tier: BETA, status: ACTIVE, trialEndsAt: null }],
  ['a trainer who subscribed to PRO during the trial', { tier: PRO, status: ACTIVE, trialEndsAt: TRIAL_END, createdAt: TRIAL_START }],
  ['a PAST_DUE PRO', { tier: PRO, status: PAST_DUE, pastDueSince: new Date(LATE_EVENING_NOW.getTime() - DAY_MS) }],
  ['a FREE', { tier: FREE, status: ACTIVE }],
  ['a trainer without a subscription row', null],
];

describe('platform-plan-service: daily iArnold message cap of the free trial', () => {
  let world;
  let trainerId;
  let userId;
  let countSpy;

  const seedPlan = (subscription) => {
    ({ trainerId, userId } = seedTrainer(world, { key: 'a', subscription }));
    world.insert('account', { userId, verifiedAt: TRIAL_START });
  };

  const seedMessages = (count, { at = LATE_EVENING_NOW, ofTrainer = trainerId } = {}) => {
    for (let index = 0; index < count; index += 1) {
      world.insert(MESSAGE_MODEL, { trainerId: ofTrainer, createdAt: at });
    }
  };

  const check = (now) => planService.assertTrialDailyMessages(world.prisma, trainerId, now);

  const countFilters = () => countSpy.mock.calls.map(([args]) => args.where);

  beforeEach(() => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(LATE_EVENING_NOW);
    world = createBillingWorld();
    countSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'count');
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('assertTrialDailyMessages while TRIALING', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it('should allow the first message of the day', async () => {
      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should allow the 30th message of the day', async () => {
      seedMessages(DAILY_MESSAGE_CAP - 1);

      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should refuse the 31st message of the day with 403 AI_TRIAL_DAILY_LIMIT / platformPlan.aiTrialDailyLimit', async () => {
      seedMessages(DAILY_MESSAGE_CAP);

      await expect(check(LATE_EVENING_NOW)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should refuse with an AppError so the route answers the unified error contract', async () => {
      seedMessages(DAILY_MESSAGE_CAP);

      const rejection = await check(LATE_EVENING_NOW).catch((error) => error);

      expect(rejection).toBeInstanceOf(AppError);
    });

    it('should refuse with the definition declared in PLATFORM_PLAN_ERRORS', async () => {
      seedMessages(DAILY_MESSAGE_CAP);

      const rejection = await check(LATE_EVENING_NOW).catch((error) => error);

      expect({ code: rejection.error, messageCode: rejection.messageCode, status: rejection.httpStatus }).toEqual(
        PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT,
      );
    });

    it('should keep refusing when the day already holds more than 30 messages', async () => {
      seedMessages(DAILY_MESSAGE_CAP + 5);

      await expect(check(LATE_EVENING_NOW)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should not count the messages of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: TRIAL_SUBSCRIPTION });
      seedMessages(DAILY_MESSAGE_CAP, { ofTrainer: other.trainerId });

      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should use the current time when no instant is given', async () => {
      vi.setSystemTime(EARLY_MORNING_NOW);
      seedMessages(DAILY_MESSAGE_CAP, { at: new Date(EARLY_MORNING_DAY_START.getTime() + MINUTE_MS) });

      await expect(planService.assertTrialDailyMessages(world.prisma, trainerId)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should start the day at the São Paulo midnight of the current time when no instant is given', async () => {
      vi.setSystemTime(EARLY_MORNING_NOW);

      await planService.assertTrialDailyMessages(world.prisma, trainerId);

      expect(countFilters()).toEqual([{ trainerId, createdAt: { gte: EARLY_MORNING_DAY_START } }]);
    });
  });

  describe('assertTrialDailyMessages day boundary (America/Sao_Paulo) while TRIALING', () => {
    beforeEach(() => {
      seedPlan(TRIAL_SUBSCRIPTION);
    });

    it.each(DAY_BOUNDARIES)('should count the rows created since the start of the local day when it is %s', async (_label, now, dayStart) => {
      await check(now);

      expect(countFilters()).toEqual([{ trainerId, createdAt: { gte: dayStart } }]);
    });

    it('should count a message logged at the very first instant of the local day', async () => {
      seedMessages(DAILY_MESSAGE_CAP - 1, { at: new Date(LATE_EVENING_DAY_START.getTime() + HOUR_MS) });
      seedMessages(1, { at: LATE_EVENING_DAY_START });

      await expect(check(LATE_EVENING_NOW)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should not count the messages logged one millisecond before the local day started', async () => {
      seedMessages(DAILY_MESSAGE_CAP, { at: new Date(LATE_EVENING_DAY_START.getTime() - 1) });

      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should count messages of the same local day that fall on the previous UTC day', async () => {
      seedMessages(DAILY_MESSAGE_CAP, { at: SAME_LOCAL_DAY_BUT_PREVIOUS_UTC_DAY });

      await expect(check(LATE_EVENING_NOW)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should allow a message at 00:30 when the 30 messages were sent before the local midnight, half an hour earlier', async () => {
      seedMessages(DAILY_MESSAGE_CAP, { at: LAST_INSTANT_OF_PREVIOUS_DAY });

      await expect(check(EARLY_MORNING_NOW)).resolves.toBeUndefined();
    });

    it('should refuse a message at 00:30 when the 30 messages were sent after the local midnight', async () => {
      seedMessages(DAILY_MESSAGE_CAP, { at: EARLY_MORNING_DAY_START });

      await expect(check(EARLY_MORNING_NOW)).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
    });

    it('should allow the 30th message of today when yesterday already held 30 messages', async () => {
      seedMessages(DAILY_MESSAGE_CAP, { at: LAST_INSTANT_OF_PREVIOUS_DAY });
      seedMessages(DAILY_MESSAGE_CAP - 1, { at: EARLY_MORNING_DAY_START });

      await expect(check(EARLY_MORNING_NOW)).resolves.toBeUndefined();
    });

    it.each(PROCESS_TIME_ZONES)('should use the São Paulo day whatever the process time zone is (%s)', async (timeZone) => {
      vi.stubEnv(TIME_ZONE_VARIABLE, timeZone);

      await check(LATE_EVENING_NOW);

      expect(countFilters()).toEqual([{ trainerId, createdAt: { gte: LATE_EVENING_DAY_START } }]);
    });
  });

  describe.each(NOT_TRIALING_PLANS)('assertTrialDailyMessages for %s', (_label, subscription) => {
    beforeEach(() => {
      seedPlan(subscription);
      seedMessages(DAILY_MESSAGE_CAP + 1);
    });

    it('should allow a message after more than 30 messages today', async () => {
      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should not count the message events at all', async () => {
      await check(LATE_EVENING_NOW).catch(() => {});

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('assertTrialDailyMessages with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
      seedPlan({ tier: BETA, status: ACTIVE, trialEndsAt: null });
      seedMessages(DAILY_MESSAGE_CAP + 1);
    });

    it('should allow the BETA trainer every new account gets with billing off', async () => {
      await expect(check(LATE_EVENING_NOW)).resolves.toBeUndefined();
    });

    it('should not count the message events', async () => {
      await check(LATE_EVENING_NOW).catch(() => {});

      expect(countSpy).not.toHaveBeenCalled();
    });
  });

  describe('assertCanUseAi keeps its answers for trainers who are not on trial', () => {
    it('should keep refusing a FREE trainer with AI_NOT_AVAILABLE after more than 30 messages today', async () => {
      seedPlan({ tier: FREE, status: ACTIVE });
      seedMessages(DAILY_MESSAGE_CAP + 1);

      await expect(planService.assertCanUseAi(world.prisma, trainerId)).rejects.toMatchObject({
        httpStatus: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.status,
        error: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.code,
        messageCode: PLATFORM_PLAN_ERRORS.AI_NOT_AVAILABLE.messageCode,
      });
    });

    it.each(NOT_TRIALING_PLANS.slice(0, 3))('should keep allowing %s after more than 30 messages today', async (_label, subscription) => {
      seedPlan(subscription);
      seedMessages(DAILY_MESSAGE_CAP + 1);

      await expect(planService.assertCanUseAi(world.prisma, trainerId)).resolves.toBeUndefined();
    });

    it.each(NOT_TRIALING_PLANS)('should never count the message events for %s', async (_label, subscription) => {
      seedPlan(subscription);
      seedMessages(DAILY_MESSAGE_CAP + 1);

      await planService.assertCanUseAi(world.prisma, trainerId).catch(() => {});

      expect(countSpy).not.toHaveBeenCalled();
    });
  });
});
