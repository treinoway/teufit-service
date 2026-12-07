import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});

import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { assertCanUseAi, getGuarantee } from '../../src/services/platform-plan-service.js';
import { processAiChat, processAiChatStream } from '../../src/services/ai-training-service.js';
import { Roles } from '../../src/constants/roles.js';
import { EmailVerificationErrorCode, EmailVerificationMessageCode } from '../../src/constants/email-verification.js';
import {
  GUARANTEE_MAX_AI_MESSAGES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  TRIAL_AI_MESSAGES_PER_DAY,
  TRIAL_TIER,
} from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { GUARANTEE_ENDS_AT, INSIDE_GUARANTEE, firstPaymentData, paidPlanRow } from '../helpers/platform-billing-guarantee-world.js';
import { drain, streamOf, textResponse } from '../helpers/ai-engine-fixtures.js';

const { DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;

const USER_ID = 'user-trainer-unverified';
const TRAINER_ID = 'trainer-unverified';
const MODELS = [
  'user',
  'account',
  'trainer',
  'platformSubscription',
  'platformSubscriptionPayment',
  'trainerStudent',
  'aiUsageEvent',
  'aiMessageEvent',
  'aiInteractionLog',
  'aiConversation',
  'aiMessage',
  'aiTokenUsage',
];

const EXPECTED_DAILY_CAP = 30;
const EXPECTED_GUARANTEE_MESSAGE_LIMIT = 50;
const REFUSED_ATTEMPTS = 5;
const ENTRY_CALL = Object.freeze({ recordMessage: true });
const MESSAGE = 'Como montar um treino de pernas?';
const REPLY = 'Comece pelo agachamento.';
const INTERACTION_LOG_FLAG = 'AI_INTERACTION_LOG_ENABLED';
const TIME_ZONE_VARIABLE = 'TZ';
const ONE_MS = 1;

const NOW = new Date('2026-12-06T15:00:00.000Z');
const TRIAL_START = new Date('2026-12-01T15:00:00.000Z');
const TRIAL_SUBSCRIPTION = Object.freeze({
  tier: TRIAL_TIER,
  status: TRIALING,
  trialEndsAt: new Date(TRIAL_START.getTime() + TRIAL_DAYS * DAY_MS),
});
const UNLIMITED_PLANS = [
  ['a paying DIAMOND', { tier: DIAMOND, status: ACTIVE, trialEndsAt: null }],
  ['a BETA', { tier: BETA, status: ACTIVE, trialEndsAt: null }],
];

const EMAIL_VERIFICATION_REQUIRED = Object.freeze({
  httpStatus: 403,
  error: EmailVerificationErrorCode.REQUIRED,
  messageCode: EmailVerificationMessageCode.REQUIRED,
});
const DAILY_LIMIT_REFUSAL = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.status,
  error: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.code,
  messageCode: PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT.messageCode,
});

// Instant from which unverified accounts are refused, read from the configuration under test.
function enforcedFrom() {
  return new Date(config.emailVerification.enforcedFrom);
}

// Creates the trainer's user (signed up at `createdAt`), an e-mail account verified or not, and the Trainer row.
async function seedTrainer({ createdAt, verified }) {
  await prisma.user.create({
    data: { id: USER_ID, email: 'trainer.unverified@example.com', firstName: 'Bia', lastName: 'Teste', roles: [Roles.TRAINER], createdAt },
  });
  await prisma.account.create({ data: { userId: USER_ID, verifiedAt: verified ? createdAt : null } });
  await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
}

// Seeds a trainer who signed up at the cut-off (subject to the rule) and never verified the e-mail.
function seedUnverifiedTrainer() {
  return seedTrainer({ createdAt: enforcedFrom(), verified: false });
}

// Seeds a trainer who signed up at the cut-off and verified the e-mail.
function seedVerifiedTrainer() {
  return seedTrainer({ createdAt: enforcedFrom(), verified: true });
}

// Seeds an unverified trainer who signed up just before the cut-off (exempt from the rule).
function seedExemptTrainer() {
  return seedTrainer({ createdAt: new Date(enforcedFrom().getTime() - ONE_MS), verified: false });
}

// Marks the trainer's e-mail as verified now.
function verifyEmail() {
  return prisma.account.create({ data: { userId: USER_ID, verifiedAt: new Date() } });
}

// Creates the trainer's PlatformSubscription row.
function seedSubscription(data) {
  return prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, ...data } });
}

// Counts the iArnold message events recorded for the trainer.
function messageEvents() {
  return prisma.aiMessageEvent.count({ where: { trainerId: TRAINER_ID } });
}

// The entry call of a turn at the plan gate: records the trainer's message.
function sendMessage() {
  return assertCanUseAi(prisma, TRAINER_ID, null, ENTRY_CALL);
}

// Sends `count` messages at the plan gate, swallowing each refusal.
async function attemptMessages(count) {
  for (let index = 0; index < count; index += 1) await sendMessage().catch(() => {});
}

// Inserts `count` message events of the trainer at the current instant.
async function seedMessageEvents(count) {
  for (let index = 0; index < count; index += 1) await prisma.aiMessageEvent.create({ data: { trainerId: TRAINER_ID } });
}

describe('ai-message-events: a message refused for an unverified e-mail is not recorded (assertCanUseAi in platform-plan-service, runTurn in ai-training-service)', () => {
  beforeEach(async () => {
    vi.stubEnv(TIME_ZONE_VARIABLE, 'UTC');
    vi.stubEnv(INTERACTION_LOG_FLAG, 'false');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
    enableBilling({ betaEndDate: BETA_END_DATE });
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  describe('constants', () => {
    it('should keep the trial daily cap at 30 messages', () => {
      expect(TRIAL_AI_MESSAGES_PER_DAY).toBe(EXPECTED_DAILY_CAP);
    });

    it('should keep the guarantee limit at 50 messages', () => {
      expect(GUARANTEE_MAX_AI_MESSAGES).toBe(EXPECTED_GUARANTEE_MESSAGE_LIMIT);
    });

    it('should resolve a cut-off before the instant under test', () => {
      expect(enforcedFrom().getTime()).toBeLessThan(NOW.getTime());
    });
  });

  describe('assertCanUseAi entry call of an unverified trainer subject to the rule, while TRIALING', () => {
    beforeEach(async () => {
      await seedUnverifiedTrainer();
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should refuse with 403 EMAIL_VERIFICATION_REQUIRED / emailVerification.required', async () => {
      await expect(sendMessage()).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
    });

    it('should not record a message event', async () => {
      await sendMessage().catch(() => {});

      expect(await messageEvents()).toBe(0);
    });

    it('should not insert any message event row at all', async () => {
      const createSpy = vi.spyOn(prisma.aiMessageEvent, 'create');

      await sendMessage().catch(() => {});

      expect(createSpy).not.toHaveBeenCalled();
    });

    it('should not count the messages of the day', async () => {
      const countSpy = vi.spyOn(prisma.aiMessageEvent, 'count');

      await sendMessage().catch(() => {});

      expect(countSpy).not.toHaveBeenCalled();
    });

    it('should leave the count at 0 after repeated refused attempts', async () => {
      await attemptMessages(REFUSED_ATTEMPTS);

      expect(await messageEvents()).toBe(0);
    });

    it('should refuse every repeated attempt with the e-mail error, never with the daily limit', async () => {
      await attemptMessages(EXPECTED_DAILY_CAP + 1);

      await expect(sendMessage()).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
    });

    describe('after the trainer verifies the e-mail', () => {
      beforeEach(async () => {
        await attemptMessages(REFUSED_ATTEMPTS);
        await verifyEmail();
      });

      it('should let 30 messages of the day through', async () => {
        for (let index = 0; index < EXPECTED_DAILY_CAP; index += 1) {
          await expect(sendMessage()).resolves.toBeUndefined();
        }
      });

      it('should refuse the 31st message with the daily limit', async () => {
        await attemptMessages(EXPECTED_DAILY_CAP);

        await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
      });

      it('should have recorded exactly the 30 answered messages before the 31st', async () => {
        await attemptMessages(EXPECTED_DAILY_CAP);

        expect(await messageEvents()).toBe(EXPECTED_DAILY_CAP);
      });
    });
  });

  describe.each(UNLIMITED_PLANS)('assertCanUseAi entry call of an unverified trainer subject to the rule, on %s plan', (_label, subscription) => {
    beforeEach(async () => {
      await seedUnverifiedTrainer();
      await seedSubscription(subscription);
    });

    it('should refuse with EMAIL_VERIFICATION_REQUIRED', async () => {
      await expect(sendMessage()).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
    });

    it('should not record the refused messages', async () => {
      await attemptMessages(REFUSED_ATTEMPTS);

      expect(await messageEvents()).toBe(0);
    });
  });

  describe('assertCanUseAi re-check without recordMessage for an unverified trainer', () => {
    beforeEach(async () => {
      await seedUnverifiedTrainer();
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should refuse with EMAIL_VERIFICATION_REQUIRED and record nothing', async () => {
      await expect(assertCanUseAi(prisma, TRAINER_ID, null)).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
      expect(await messageEvents()).toBe(0);
    });
  });

  describe('assertCanUseAi entry call of a verified trainer (guard)', () => {
    beforeEach(async () => {
      await seedVerifiedTrainer();
      await seedSubscription(TRIAL_SUBSCRIPTION);
    });

    it('should record exactly one event per message', async () => {
      await sendMessage();
      await sendMessage();
      await sendMessage();

      expect(await messageEvents()).toBe(3);
    });

    it('should still record the message refused by the daily limit', async () => {
      await seedMessageEvents(EXPECTED_DAILY_CAP);

      await expect(sendMessage()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
      expect(await messageEvents()).toBe(EXPECTED_DAILY_CAP + 1);
    });
  });

  describe.each([['TRIALING', TRIAL_SUBSCRIPTION], ...UNLIMITED_PLANS])(
    'assertCanUseAi entry call of an unverified trainer exempt from the rule (signed up before the cut-off), %s (guard)',
    (_label, subscription) => {
      beforeEach(async () => {
        await seedExemptTrainer();
        await seedSubscription(subscription);
      });

      it('should let the message through', async () => {
        await expect(sendMessage()).resolves.toBeUndefined();
      });

      it('should record exactly one event per message', async () => {
        await sendMessage();
        await sendMessage();

        expect(await messageEvents()).toBe(2);
      });
    },
  );

  describe('the guarantee of a paid plan whose trainer has an unverified e-mail', () => {
    const storedSubscription = () => prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } });

    const guarantee = async () => getGuarantee(prisma, await storedSubscription(), INSIDE_GUARANTEE);

    beforeEach(async () => {
      vi.setSystemTime(INSIDE_GUARANTEE);
      await seedUnverifiedTrainer();
      const subscription = await seedSubscription(paidPlanRow());
      await prisma.platformSubscriptionPayment.create({ data: firstPaymentData(subscription.id) });
      await seedMessageEvents(EXPECTED_GUARANTEE_MESSAGE_LIMIT);
    });

    it('should be eligible with 50 recorded messages (guard)', async () => {
      await expect(guarantee()).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should keep the count at 50 after refused unverified attempts', async () => {
      await attemptMessages(REFUSED_ATTEMPTS);

      expect(await messageEvents()).toBe(EXPECTED_GUARANTEE_MESSAGE_LIMIT);
    });

    it('should stay eligible after refused unverified attempts', async () => {
      await attemptMessages(REFUSED_ATTEMPTS);

      await expect(guarantee()).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should stop being eligible once the verified trainer sends the 51st message (guard)', async () => {
      await verifyEmail();

      await sendMessage();

      await expect(guarantee()).resolves.toMatchObject({ eligible: false });
    });
  });

  describe('processAiChat / processAiChatStream (runTurn)', () => {
    let provider;

    const chat = () => processAiChat(USER_ID, { message: MESSAGE }, { provider });

    const stream = () => processAiChatStream(USER_ID, { message: MESSAGE }, { provider });

    beforeEach(() => {
      provider = {
        chat: vi.fn().mockResolvedValue(textResponse(REPLY)),
        chatStream: vi.fn(streamOf(textResponse(REPLY))),
        buildToolResultMessages: vi.fn(),
      };
    });

    describe('for an unverified trainer subject to the rule, while TRIALING', () => {
      beforeEach(async () => {
        await seedUnverifiedTrainer();
        await seedSubscription(TRIAL_SUBSCRIPTION);
      });

      it('should reject processAiChat with EMAIL_VERIFICATION_REQUIRED without calling the model', async () => {
        await expect(chat()).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
        expect(provider.chat).not.toHaveBeenCalled();
      });

      it('should not record the message refused by processAiChat', async () => {
        await chat().catch(() => {});

        expect(await messageEvents()).toBe(0);
      });

      it('should reject processAiChatStream before any event without calling the model', async () => {
        await expect(stream().next()).rejects.toMatchObject(EMAIL_VERIFICATION_REQUIRED);
        expect(provider.chatStream).not.toHaveBeenCalled();
      });

      it('should not record the message refused by processAiChatStream', async () => {
        await stream().next().catch(() => {});

        expect(await messageEvents()).toBe(0);
      });

      it('should answer 30 messages after verifying, despite earlier refused attempts, and refuse the 31st', async () => {
        for (let index = 0; index < REFUSED_ATTEMPTS; index += 1) await chat().catch(() => {});
        await verifyEmail();
        for (let index = 0; index < EXPECTED_DAILY_CAP; index += 1) {
          await expect(chat()).resolves.toMatchObject({ message: REPLY });
        }

        await expect(chat()).rejects.toMatchObject(DAILY_LIMIT_REFUSAL);
        expect(provider.chat).toHaveBeenCalledTimes(EXPECTED_DAILY_CAP);
      });
    });

    describe.each([
      ['a verified trainer', seedVerifiedTrainer],
      ['an unverified trainer exempt from the rule', seedExemptTrainer],
    ])('for %s, while TRIALING (guard)', (_label, seed) => {
      beforeEach(async () => {
        await seed();
        await seedSubscription(TRIAL_SUBSCRIPTION);
      });

      it('should record exactly one event per answered message, chat and stream', async () => {
        await chat();
        await drain(stream());

        expect(await messageEvents()).toBe(2);
      });
    });
  });
});
