import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainerInvite: { findUnique: vi.fn(), updateMany: vi.fn() },
    trainer: { findUnique: vi.fn(), findFirst: vi.fn() },
    platformSubscription: { findUnique: vi.fn(), create: vi.fn(), upsert: vi.fn(), update: vi.fn() },
    $queryRaw: vi.fn(),
    $transaction: vi.fn(),
  },
}));
vi.mock('../../src/services/user-service.js', () => ({ setActiveProfileToTrainer: vi.fn() }));
vi.mock('../../src/services/platform-plan-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  reactivateStudentsUpToCap: vi.fn(),
}));
vi.mock('../../src/services/email-verification-service.js', () => ({ markEmailVerifiedFromInboxProof: vi.fn() }));
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerInviteEmail: vi.fn(), sendEmailVerificationEmail: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { markEmailVerifiedFromInboxProof } from '../../src/services/email-verification-service.js';
import { InviteStatus } from '../../src/constants/trainer-invite.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { hasBillingSubscription } from '../../src/helpers/platform-billing.js';
import { setTrainerTier } from '../../src/services/admin-trainer-service.js';
import { redeemInvite } from '../../src/services/trainer-invite-service.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { DAY_MS, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, seedStripePaidTrainer } from '../helpers/stripe-billing-fixtures.js';

const { FREE, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const STRIPE_SUBSCRIPTION_ID = 'sub_invitee';
const TRAINER_ID = 'trainer-invitee';
const USER_ID = 'user-invitee';
const INVITE_EMAIL = 'invitee@example.com';
const CODE = 'TF-ABCD-EFGH-12';

describe('a paid subscription with either provider (criterion 15)', () => {
  describe('hasBillingSubscription', () => {
    it.each([
      ['an Asaas subscription', true, { asaasSubscriptionId: 'sub_asaas' }],
      ['a Stripe subscription', true, { stripeSubscriptionId: 'sub_stripe' }],
      ['no subscription link', false, { asaasSubscriptionId: null, stripeSubscriptionId: null }],
    ])('should treat a row with %s as paid: %s', (_label, expected, row) => {
      expect(hasBillingSubscription({ tier: PRO, ...row })).toBe(expected);
    });

    it('should answer false without a row', () => {
      expect(hasBillingSubscription(null)).toBe(false);
    });
  });

  describe('admin setTrainerTier', () => {
    let world;
    let paid;

    beforeEach(() => {
      world = createBillingWorld();
      paid = seedStripePaidTrainer(world, createStripeFake(), { tier: PRO, periodStart: new Date(NOW.getTime() - 5 * DAY_MS), periodEnd: new Date(NOW.getTime() + 25 * DAY_MS) });
    });

    it('should refuse BETA for a trainer who pays through Stripe', async () => {
      const failure = await setTrainerTier(world.prisma, { trainerId: paid.trainerId, tier: BETA }).catch((error) => error);

      expect(failure).toMatchObject({ httpStatus: PLATFORM_PLAN_ERRORS.BETA_WITH_PAID_SUBSCRIPTION.status, error: PLATFORM_PLAN_ERRORS.BETA_WITH_PAID_SUBSCRIPTION.code });
      expect(world.row('platformSubscription', { trainerId: paid.trainerId }).tier).toBe(PRO);
    });

    it('should answer hasAsaasSubscription true for a trainer who pays through Stripe', async () => {
      const result = await setTrainerTier(world.prisma, { trainerId: paid.trainerId, tier: DIAMOND });

      expect(result.hasAsaasSubscription).toBe(true);
    });
  });

  describe('trainer invite BETA grant with platform billing off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
      prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
      prisma.trainerInvite.findUnique.mockResolvedValue({
        id: 'invite-1',
        email: INVITE_EMAIL,
        codeHash: 'hash',
        status: InviteStatus.PENDING,
        userId: null,
        expiresAt: new Date(Date.now() + DAY_MS),
      });
      prisma.trainerInvite.updateMany.mockResolvedValue({ count: 1 });
      prisma.$queryRaw.mockResolvedValue([]);
      prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID, userId: USER_ID });
      prisma.trainer.findFirst.mockResolvedValue({ id: TRAINER_ID, userId: USER_ID });
      prisma.platformSubscription.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, tier: FREE, status: ACTIVE, asaasSubscriptionId: null, stripeSubscriptionId: STRIPE_SUBSCRIPTION_ID });
      prisma.platformSubscription.upsert.mockResolvedValue({});
      prisma.platformSubscription.update.mockResolvedValue({});
      prisma.platformSubscription.create.mockResolvedValue({});
      setActiveProfileToTrainer.mockResolvedValue({ userId: USER_ID, activeProfile: 'trainer' });
      markEmailVerifiedFromInboxProof.mockResolvedValue(true);
    });

    afterEach(() => {
      restoreBillingConfig();
    });

    it('should not replace a row linked to a Stripe subscription with BETA', async () => {
      await redeemInvite({ user: { id: USER_ID, email: INVITE_EMAIL }, code: CODE });

      const writes = [
        ...prisma.platformSubscription.upsert.mock.calls.flatMap(([args]) => [args.create, args.update]),
        ...prisma.platformSubscription.update.mock.calls.map(([args]) => args.data),
        ...prisma.platformSubscription.create.mock.calls.map(([args]) => args.data),
      ];
      expect(writes.map((data) => data?.tier).filter(Boolean)).toEqual([]);
    });
  });
});
