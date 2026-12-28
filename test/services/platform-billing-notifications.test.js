import { describe, it, expect, vi, beforeEach } from 'vitest';

import { WITH_RECIPIENT, notifyOnce } from '../../src/services/platform-billing-notifications.js';
import { PLATFORM_BILLING_EVENTS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { createLogger, seedTrainer } from '../helpers/platform-billing-fixtures.js';

const { PAYMENT_FAILED, PLAN_DOWNGRADED } = PLATFORM_BILLING_EVENTS;
const REFERENCE = 'stripe-invoice:in_renewal_a';
const OTHER_REFERENCE = 'stripe-invoice:in_renewal_b';
const DELETED_AT = new Date('2026-12-01T12:00:00.000Z');
const SEND_FAILURE = new Error('smtp down');
const DATABASE_DOWN = Object.assign(new Error('connection lost'), { code: 'P1001' });

describe('WITH_RECIPIENT', () => {
  it('should include only the email, first name and deletion date of the trainer user', () => {
    expect(WITH_RECIPIENT).toEqual({
      trainer: { select: { user: { select: { email: true, firstName: true, deletedAt: true } } } },
    });
  });

  it('should be frozen so no caller can widen the include for the others', () => {
    expect(Object.isFrozen(WITH_RECIPIENT)).toBe(true);
  });
});

describe('notifyOnce', () => {
  let world;
  let context;
  let send;
  let trainerId;
  let email;
  let firstName;

  const loadSubscription = () => world.prisma.platformSubscription.findUnique({ where: { trainerId }, include: WITH_RECIPIENT });
  const notify = async (overrides = {}) =>
    notifyOnce(world.prisma, context, await loadSubscription(), { event: PAYMENT_FAILED, reference: REFERENCE, send, ...overrides });
  const claims = () => world.rows('platformBillingNotification');

  beforeEach(() => {
    world = createBillingWorld();
    context = { logger: createLogger() };
    send = vi.fn().mockResolvedValue(undefined);
    ({ trainerId, email } = seedTrainer(world, { subscription: { tier: PLATFORM_PLAN_TIERS.PRO } }));
    firstName = world.row('user', { email }).firstName;
  });

  describe('first notification', () => {
    it('should send the email to the trainer user and answer true', async () => {
      const sent = await notify();

      expect(sent).toBe(true);
      expect(send).toHaveBeenCalledExactlyOnceWith({ to: email, firstName });
    });

    it('should record the trainer, event and reference of the email', async () => {
      await notify();

      expect(claims()).toEqual([expect.objectContaining({ trainerId, event: PAYMENT_FAILED, reference: REFERENCE })]);
    });

    it('should record the claim before sending, so a concurrent run cannot send it too', async () => {
      let claimsWhileSending;
      send.mockImplementation(async () => {
        claimsWhileSending = claims().length;
      });

      await notify();

      expect(claimsWhileSending).toBe(1);
    });
  });

  describe('repeat notification', () => {
    it('should not send again for the same trainer, event and reference, and answer false', async () => {
      await notify();
      send.mockClear();

      const sent = await notify();

      expect(sent).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(claims()).toHaveLength(1);
    });

    it('should send for the same event with another reference', async () => {
      await notify();

      const sent = await notify({ reference: OTHER_REFERENCE });

      expect(sent).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('should send for the same reference with another event', async () => {
      await notify();

      const sent = await notify({ event: PLAN_DOWNGRADED });

      expect(sent).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    });
  });

  describe('failed send', () => {
    beforeEach(() => {
      send.mockRejectedValueOnce(SEND_FAILURE);
    });

    it('should answer false and log the failure with the trainer and event', async () => {
      const sent = await notify();

      expect(sent).toBe(false);
      expect(context.logger.error).toHaveBeenCalledWith(expect.objectContaining({ err: SEND_FAILURE, trainerId, event: PAYMENT_FAILED }), expect.any(String));
    });

    it('should free the claim so the next run sends the email', async () => {
      await notify();

      const retried = await notify();

      expect(retried).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
      expect(claims()).toHaveLength(1);
    });

    it('should free only its own claim, not the claims of other references', async () => {
      await notify({ reference: OTHER_REFERENCE, send: vi.fn().mockResolvedValue(undefined) });

      await notify();

      expect(claims()).toEqual([expect.objectContaining({ trainerId, event: PAYMENT_FAILED, reference: OTHER_REFERENCE })]);
    });
  });

  describe('no recipient', () => {
    it.each([
      ['the user was deleted', { deletedAt: DELETED_AT }],
      ['the user has no email', { email: null }],
    ])('should neither claim nor send when %s', async (_label, userChange) => {
      const subscription = await loadSubscription();
      subscription.trainer.user = { ...subscription.trainer.user, ...userChange };

      const sent = await notifyOnce(world.prisma, context, subscription, { event: PAYMENT_FAILED, reference: REFERENCE, send });

      expect(sent).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(claims()).toEqual([]);
    });

    it('should neither claim nor send for a row loaded without WITH_RECIPIENT', async () => {
      const bareRow = world.row('platformSubscription', { trainerId });

      const sent = await notifyOnce(world.prisma, context, bareRow, { event: PAYMENT_FAILED, reference: REFERENCE, send });

      expect(sent).toBe(false);
      expect(send).not.toHaveBeenCalled();
      expect(claims()).toEqual([]);
    });
  });

  describe('database failure', () => {
    it('should rethrow a claim error that is not a unique violation, without sending', async () => {
      const prisma = { platformBillingNotification: { create: vi.fn().mockRejectedValue(DATABASE_DOWN), deleteMany: vi.fn() } };

      await expect(notifyOnce(prisma, context, await loadSubscription(), { event: PAYMENT_FAILED, reference: REFERENCE, send })).rejects.toBe(DATABASE_DOWN);
      expect(send).not.toHaveBeenCalled();
    });
  });
});
