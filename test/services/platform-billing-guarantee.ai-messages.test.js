import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as planService from '../../src/services/platform-plan-service.js';
import * as planConstants from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  BEFORE_PAYING,
  EIGHT_DAYS_AFTER_PAYING,
  GUARANTEE_ENDS_AT,
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  PAID_AT,
  paidPlanRow,
  seedAiActions,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';

const MESSAGE_MODEL = 'aiMessageEvent';
const GUARANTEE_MAX_AI_MESSAGES = 50;
const ONE_OVER_THE_MESSAGE_LIMIT = GUARANTEE_MAX_AI_MESSAGES + 1;
const ONE_OVER_THE_ACTION_LIMIT = GUARANTEE_MAX_AI_ACTIONS + 1;
const MESSAGES_BEFORE_PAYING = 80;

// Inserts `count` iArnold message events of the trainer, all created at the given instant.
function seedAiMessages(world, trainerId, count, createdAt) {
  for (let index = 0; index < count; index += 1) world.insert(MESSAGE_MODEL, { trainerId, createdAt });
}

describe('platform-plan-service: getGuarantee and resolveGuarantee limit the iArnold messages since paying', () => {
  let world;
  let trainerId;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const guaranteeAt = (now) => planService.getGuarantee(world.prisma, storedSubscription(), now);

  const resolvedAt = (now) => planService.resolveGuarantee(world.prisma, storedSubscription(), now);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    enableBilling({ betaEndDate: BETA_END_DATE });
    ({ trainerId } = seedTrainer(world, { subscription: paidPlanRow() }));
    seedPayment(world, storedSubscription().id);
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('constants', () => {
    it('should allow at most 50 iArnold messages inside the guarantee', () => {
      expect(planConstants.GUARANTEE_MAX_AI_MESSAGES).toBe(GUARANTEE_MAX_AI_MESSAGES);
    });

    it('should keep the limit of 20 iArnold actions', () => {
      expect(planConstants.GUARANTEE_MAX_AI_ACTIONS).toBe(GUARANTEE_MAX_AI_ACTIONS);
    });
  });

  describe('messages since the payment', () => {
    it('should be eligible with exactly 50 messages since paying', async () => {
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should not be eligible with 51 messages since paying, still answering when the guarantee ends', async () => {
      seedAiMessages(world, trainerId, ONE_OVER_THE_MESSAGE_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should not hand the payment to refund with 51 messages since paying', async () => {
      seedAiMessages(world, trainerId, ONE_OVER_THE_MESSAGE_LIMIT, INSIDE_GUARANTEE);

      await expect(resolvedAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false, endsAt: GUARANTEE_ENDS_AT, payment: null });
    });

    it('should still hand the payment to refund with exactly 50 messages since paying', async () => {
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);

      const guarantee = await resolvedAt(INSIDE_GUARANTEE);

      expect(guarantee.eligible).toBe(true);
      expect(guarantee.payment).toMatchObject({ paidAt: PAID_AT });
    });

    it('should not count the messages sent before paying', async () => {
      seedAiMessages(world, trainerId, MESSAGES_BEFORE_PAYING, BEFORE_PAYING);
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should count a message sent one millisecond before paying as before paying', async () => {
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);
      seedAiMessages(world, trainerId, 1, new Date(PAID_AT.getTime() - 1));

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should count a message sent at the very instant of the payment', async () => {
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);
      seedAiMessages(world, trainerId, 1, PAID_AT);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should not count the messages of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: null });
      seedAiMessages(world, other.trainerId, ONE_OVER_THE_MESSAGE_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should count the messages with a filter on the trainer and the payment instant', async () => {
      const countSpy = vi.spyOn(world.prisma[MESSAGE_MODEL], 'count');

      await guaranteeAt(INSIDE_GUARANTEE);

      expect(countSpy).toHaveBeenCalledWith({ where: { trainerId, createdAt: { gte: PAID_AT } } });
    });
  });

  describe('messages and actions together', () => {
    it('should be eligible with 20 actions and 50 messages since paying', async () => {
      seedAiActions(world, trainerId, GUARANTEE_MAX_AI_ACTIONS, INSIDE_GUARANTEE);
      seedAiMessages(world, trainerId, GUARANTEE_MAX_AI_MESSAGES, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should not be eligible with 21 actions even with no message event', async () => {
      seedAiActions(world, trainerId, ONE_OVER_THE_ACTION_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should not be eligible with 51 messages even with no action', async () => {
      seedAiMessages(world, trainerId, ONE_OVER_THE_MESSAGE_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should stay not eligible after the 7 days whatever the messages', async () => {
      await expect(guaranteeAt(EIGHT_DAYS_AFTER_PAYING)).resolves.toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT });
    });
  });
});
