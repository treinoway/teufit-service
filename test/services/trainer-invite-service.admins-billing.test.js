import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/services/user-service.js', () => ({ setActiveProfileToTrainer: vi.fn() }));
vi.mock('../../src/services/email-verification-service.js', () => ({ markEmailVerifiedFromInboxProof: vi.fn() }));
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerInviteEmail: vi.fn(), sendEmailVerificationEmail: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { markEmailVerifiedFromInboxProof } from '../../src/services/email-verification-service.js';
import { redeemInvite } from '../../src/services/trainer-invite-service.js';
import { InviteStatus } from '../../src/constants/trainer-invite.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { HOUR_MS, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { ADMIN_TRAINER_ROLES, PLAIN_TRAINER_ROLES, enableBillingForAdmins } from '../helpers/platform-billing-admins.js';

const { FREE, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE } = PLATFORM_SUBSCRIPTION_STATUSES;
const CODE = 'TF-ABCD-EFGH-12';
const NORMALIZED_CODE = 'ABCDEFGH12';
const USER_ID = 'user-admins-invite';
const TRAINER_ID = 'trainer-admins-invite';
const INVITE_ID = 'invite-admins-1';
const INVITE_EMAIL = 'invitee@example.com';
const MODELS = ['user', 'trainer', 'trainerInvite', 'platformSubscription', 'trainerStudent'];

describe('redeemInvite BETA grant with PLATFORM_BILLING_ENABLED=admins', () => {
  const seedRedeemer = async (roles) => {
    await prisma.user.create({ data: { id: USER_ID, email: INVITE_EMAIL, roles: [...roles] } });
    await prisma.trainer.create({ data: { id: TRAINER_ID, userId: USER_ID } });
    await prisma.platformSubscription.create({ data: { trainerId: TRAINER_ID, tier: FREE, status: ACTIVE } });
  };

  const storedTier = async () => (await prisma.platformSubscription.findUnique({ where: { trainerId: TRAINER_ID } })).tier;

  beforeEach(async () => {
    for (const model of MODELS) await prisma[model].deleteMany();
    await prisma.trainerInvite.create({
      data: {
        id: INVITE_ID,
        email: INVITE_EMAIL,
        codeHash: crypto.createHash('sha256').update(NORMALIZED_CODE).digest('hex'),
        status: InviteStatus.PENDING,
        userId: null,
        expiresAt: new Date(Date.now() + HOUR_MS),
      },
    });
    setActiveProfileToTrainer.mockResolvedValue({ userId: USER_ID, activeProfile: 'trainer' });
    markEmailVerifiedFromInboxProof.mockResolvedValue(true);
    enableBillingForAdmins();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  it('should replace the unbilled FREE row of a non-admin trainer with BETA, as with billing off', async () => {
    await seedRedeemer(PLAIN_TRAINER_ROLES);

    await redeemInvite({ user: { id: USER_ID, email: INVITE_EMAIL }, code: CODE });

    expect(await storedTier()).toBe(BETA);
  });

  it('should not grant BETA to an admin trainer, as with billing on', async () => {
    await seedRedeemer(ADMIN_TRAINER_ROLES);

    await redeemInvite({ user: { id: USER_ID, email: INVITE_EMAIL }, code: CODE });

    expect(await storedTier()).toBe(FREE);
  });

  it('should decide by the stored roles, not by roles carried on the caller-supplied user', async () => {
    await seedRedeemer(PLAIN_TRAINER_ROLES);

    await redeemInvite({ user: { id: USER_ID, email: INVITE_EMAIL, roles: [...ADMIN_TRAINER_ROLES] }, code: CODE });

    expect(await storedTier()).toBe(BETA);
  });
});
