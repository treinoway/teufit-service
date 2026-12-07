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
vi.mock('../../src/services/email-verification-service.js', () => ({ markEmailVerifiedFromInboxProof: vi.fn() }));
vi.mock('../../src/services/platform-plan-service.js', () => ({
  reactivateStudentsUpToCap: vi.fn(),
  getTrainerPlan: vi.fn(),
}));
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerInviteEmail: vi.fn(), sendEmailVerificationEmail: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { markEmailVerifiedFromInboxProof } from '../../src/services/email-verification-service.js';
import { reactivateStudentsUpToCap } from '../../src/services/platform-plan-service.js';
import { InviteStatus } from '../../src/constants/trainer-invite.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { redeemInvite } from '../../src/services/trainer-invite-service.js';
import { enableBilling, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';

const { FREE, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const CODE = 'TF-ABCD-EFGH-12';
const INVITE_ID = 'invite-1';
const USER_ID = 'user-1';
const TRAINER_ID = 'trainer-1';
const INVITE_EMAIL = 'invitee@example.com';
const HOUR_MS = 60 * 60 * 1000;
const USER = Object.freeze({ id: USER_ID, email: INVITE_EMAIL });

// Builds a pending invite row with overridable fields.
function pendingInvite(overrides = {}) {
  return {
    id: INVITE_ID,
    email: INVITE_EMAIL,
    codeHash: 'hash',
    status: InviteStatus.PENDING,
    userId: null,
    expiresAt: new Date(Date.now() + HOUR_MS),
    ...overrides,
  };
}

// Lists every tier written to platformSubscription by any write method.
function writtenTiers() {
  const payloads = [
    ...prisma.platformSubscription.create.mock.calls.map(([args]) => args.data),
    ...prisma.platformSubscription.upsert.mock.calls.flatMap(([args]) => [args.create, args.update]),
    ...prisma.platformSubscription.update.mock.calls.map(([args]) => args.data),
  ];
  return payloads.map((data) => data?.tier).filter(Boolean);
}

describe('trainer-invite-service redeemInvite and the BETA grant under platform billing', () => {
  beforeEach(() => {
    prisma.$transaction.mockImplementation(async (callback) => callback(prisma));
    prisma.trainerInvite.findUnique.mockResolvedValue(pendingInvite());
    prisma.trainerInvite.updateMany.mockResolvedValue({ count: 1 });
    prisma.$queryRaw.mockResolvedValue([]);
    prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID, userId: USER_ID });
    prisma.trainer.findFirst.mockResolvedValue({ id: TRAINER_ID, userId: USER_ID });
    prisma.platformSubscription.findUnique.mockResolvedValue(null);
    prisma.platformSubscription.create.mockResolvedValue({});
    prisma.platformSubscription.upsert.mockResolvedValue({});
    prisma.platformSubscription.update.mockResolvedValue({});
    setActiveProfileToTrainer.mockResolvedValue({ userId: USER_ID, activeProfile: 'trainer' });
    markEmailVerifiedFromInboxProof.mockResolvedValue(true);
    reactivateStudentsUpToCap.mockResolvedValue(undefined);
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  describe('with PLATFORM_BILLING_ENABLED on', () => {
    beforeEach(() => {
      enableBilling();
    });

    it('should not grant BETA to a user without a subscription row', async () => {
      await redeemInvite({ user: USER, code: CODE });

      expect(writtenTiers()).toEqual([]);
    });

    it('should not replace the FREE row of an existing trainer with BETA', async () => {
      prisma.platformSubscription.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, tier: FREE, status: ACTIVE, asaasSubscriptionId: null });

      await redeemInvite({ user: USER, code: CODE });

      expect(writtenTiers()).toEqual([]);
    });

    it('should leave the trial of a new trainer as it is', async () => {
      prisma.platformSubscription.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, tier: DIAMOND, status: TRIALING, asaasSubscriptionId: null });

      await redeemInvite({ user: USER, code: CODE });

      expect(prisma.platformSubscription.upsert).not.toHaveBeenCalled();
      expect(prisma.platformSubscription.update).not.toHaveBeenCalled();
    });

    it('should not reactivate blocked students, since no plan was granted', async () => {
      await redeemInvite({ user: USER, code: CODE });

      expect(reactivateStudentsUpToCap).not.toHaveBeenCalled();
    });

    it('should still accept the invite and grant the trainer profile', async () => {
      const result = await redeemInvite({ user: USER, code: CODE });

      expect(setActiveProfileToTrainer).toHaveBeenCalledWith(USER_ID);
      expect(prisma.trainerInvite.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: InviteStatus.ACCEPTED, userId: USER_ID }) }),
      );
      expect(result.preferences).toEqual({ userId: USER_ID, activeProfile: 'trainer' });
    });

    it('should not grant BETA on the idempotent reuse of an accepted invite', async () => {
      prisma.trainerInvite.findUnique.mockResolvedValue(pendingInvite({ status: InviteStatus.ACCEPTED, userId: USER_ID }));

      await redeemInvite({ user: USER, code: CODE });

      expect(writtenTiers()).toEqual([]);
    });
  });

  describe('with PLATFORM_BILLING_ENABLED off', () => {
    beforeEach(() => {
      setBillingConfig({ enabled: false });
    });

    it('should still grant BETA ACTIVE to a user without a subscription row', async () => {
      await redeemInvite({ user: USER, code: CODE });

      expect(prisma.platformSubscription.upsert).toHaveBeenCalledOnce();
      expect(prisma.platformSubscription.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { trainerId: TRAINER_ID },
          create: { trainerId: TRAINER_ID, tier: BETA, status: ACTIVE },
        }),
      );
    });

    it('should still replace an unbilled FREE row with BETA', async () => {
      prisma.platformSubscription.findUnique.mockResolvedValue({ trainerId: TRAINER_ID, tier: FREE, status: ACTIVE, asaasSubscriptionId: null });

      await redeemInvite({ user: USER, code: CODE });

      expect(prisma.platformSubscription.upsert.mock.calls[0][0].update).toMatchObject({ tier: BETA, status: ACTIVE });
    });

    it('should still reactivate blocked students after the grant', async () => {
      await redeemInvite({ user: USER, code: CODE });

      expect(reactivateStudentsUpToCap).toHaveBeenCalledWith(prisma, TRAINER_ID);
    });
  });
});
