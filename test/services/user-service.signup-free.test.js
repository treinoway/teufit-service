import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  return { prisma: createBillingWorld().prisma };
});
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerWelcomeEmail: vi.fn(), sendTrainerInviteEmail: vi.fn(), sendEmailVerificationEmail: vi.fn() },
}));
vi.mock('../../src/services/trainer-example-routine-service.js', () => ({ seedExampleRoutine: vi.fn() }));
vi.mock('../../src/services/address-service.js', () => ({ getAddressByPostalCode: vi.fn() }));
vi.mock('../../src/services/trainer-onboarding-service.js', () => ({ maybeMarkProfileComplete: vi.fn() }));
vi.mock('../../src/services/email-verification-service.js', () => ({ markEmailVerifiedFromInboxProof: vi.fn() }));
vi.mock('../../src/helpers/email-lookup.js', () => ({ findUserIdByEmailCaseInsensitive: vi.fn() }));
vi.mock('../../src/helpers/password.js', () => ({ hashPassword: vi.fn() }));

import { prisma } from '../../src/db.js';
import { markEmailVerifiedFromInboxProof } from '../../src/services/email-verification-service.js';
import { findUserIdByEmailCaseInsensitive } from '../../src/helpers/email-lookup.js';
import { hashPassword } from '../../src/helpers/password.js';
import { setActiveProfileToTrainer } from '../../src/services/user-service.js';
import { redeemInvite, signupWithInvite } from '../../src/services/trainer-invite-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import { Roles } from '../../src/constants/roles.js';
import { InviteStatus } from '../../src/constants/trainer-invite.js';
import { PLAN_LIMITS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { DAY_MS, HOUR_MS, TRIAL_DAYS, enableBilling, restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { enableBillingForAdmins } from '../helpers/platform-billing-admins.js';

const { FREE, BETA, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const USER_ID = 'user-signup-free';
const EXISTING_TRAINER_ID = 'trainer-signup-free-existing';
const USER_EMAIL = 'new.trainer@example.com';
const INVITE_ID = 'invite-signup-free';
const INVITE_CODE = 'TF-ABCD-EFGH-12';
const NORMALIZED_INVITE_CODE = 'ABCDEFGH12';
const PASSWORD = 'StrongPassw0rd!';
const MODELS = ['user', 'trainer', 'trainerInvite', 'platformSubscription', 'trainerStudent', 'userPreferences', 'account', 'pendingSignup'];

const BILLING_MODES = [
  ['on', () => enableBilling()],
  ['off', () => setBillingConfig({ enabled: false })],
  ['admins', () => enableBillingForAdmins()],
];

const SIGNUP_ROLES = [
  ['a user with no roles', []],
  ['a student', [Roles.STUDENT]],
  ['an admin', [Roles.ADMIN]],
];

// Seeds the user who signs up or becomes a trainer, with the given stored roles.
function seedUser(roles) {
  return prisma.user.create({ data: { id: USER_ID, email: USER_EMAIL, firstName: 'Bia', roles: [...roles] } });
}

// Seeds a pending trainer invite bound to USER_EMAIL whose code is INVITE_CODE.
function seedPendingInvite() {
  return prisma.trainerInvite.create({
    data: {
      id: INVITE_ID,
      email: USER_EMAIL,
      codeHash: crypto.createHash('sha256').update(NORMALIZED_INVITE_CODE).digest('hex'),
      status: InviteStatus.PENDING,
      userId: null,
      expiresAt: new Date(NOW.getTime() + HOUR_MS),
    },
  });
}

// Reads every platform subscription row of the trainer that belongs to the user.
async function subscriptionsOfUser(userId) {
  const trainer = await prisma.trainer.findUnique({ where: { userId } });
  return prisma.platformSubscription.findMany({ where: { trainerId: trainer.id } });
}

// Reads the only platform subscription row of the trainer that belongs to the user.
async function onlySubscriptionOfUser(userId) {
  const rows = await subscriptionsOfUser(userId);
  expect(rows).toHaveLength(1);
  return rows[0];
}

describe('new trainers start on FREE: no 14-day DIAMOND trial, no BETA (user-service setActiveProfileToTrainer)', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await prisma[model].deleteMany();
    markEmailVerifiedFromInboxProof.mockResolvedValue(true);
    findUserIdByEmailCaseInsensitive.mockResolvedValue(null);
    hashPassword.mockReturnValue('scrypt$hashed');
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(BILLING_MODES)('with PLATFORM_BILLING_ENABLED %s', (_mode, applyBillingMode) => {
    beforeEach(() => {
      applyBillingMode();
    });

    describe.each(SIGNUP_ROLES)('open signup / become-trainer of %s', (_label, roles) => {
      it('should store a single ACTIVE FREE subscription', async () => {
        await seedUser(roles);

        await setActiveProfileToTrainer(USER_ID);

        expect(await onlySubscriptionOfUser(USER_ID)).toMatchObject({ tier: FREE, status: ACTIVE });
      });

      it('should store no trial end, no Asaas link and no pending tier', async () => {
        await seedUser(roles);

        await setActiveProfileToTrainer(USER_ID);

        expect(await onlySubscriptionOfUser(USER_ID)).toMatchObject({
          trialEndsAt: null,
          asaasSubscriptionId: null,
          asaasCustomerId: null,
          pendingTier: null,
        });
      });

      it('should read as FREE with the FREE limits right after signup', async () => {
        await seedUser(roles);

        await setActiveProfileToTrainer(USER_ID);

        const trainer = await prisma.trainer.findUnique({ where: { userId: USER_ID } });
        expect(await getTrainerPlan(prisma, trainer.id)).toMatchObject({ tier: FREE, status: ACTIVE, limits: PLAN_LIMITS.FREE });
      });
    });

    it('should leave a DIAMOND trial that already runs untouched when become-trainer is called again', async () => {
      const trialEndsAt = new Date(NOW.getTime() + TRIAL_DAYS * DAY_MS);
      await seedUser([Roles.TRAINER]);
      await prisma.trainer.create({ data: { id: EXISTING_TRAINER_ID, userId: USER_ID } });
      await prisma.platformSubscription.create({ data: { trainerId: EXISTING_TRAINER_ID, tier: DIAMOND, status: TRIALING, trialEndsAt } });

      await setActiveProfileToTrainer(USER_ID);

      expect(await onlySubscriptionOfUser(USER_ID)).toMatchObject({ tier: DIAMOND, status: TRIALING, trialEndsAt });
    });

    it('should keep reading a running trial as DIAMOND TRIALING', async () => {
      const trialEndsAt = new Date(NOW.getTime() + TRIAL_DAYS * DAY_MS);
      await seedUser([Roles.TRAINER]);
      await prisma.trainer.create({ data: { id: EXISTING_TRAINER_ID, userId: USER_ID } });
      await prisma.platformSubscription.create({ data: { trainerId: EXISTING_TRAINER_ID, tier: DIAMOND, status: TRIALING, trialEndsAt } });

      expect(await getTrainerPlan(prisma, EXISTING_TRAINER_ID)).toMatchObject({ tier: DIAMOND, status: TRIALING });
    });
  });

  describe('trainer invites still grant BETA exactly as before', () => {
    describe.each([
      ['off', () => setBillingConfig({ enabled: false })],
      ['admins (the invited user is not an admin)', () => enableBillingForAdmins()],
    ])('with PLATFORM_BILLING_ENABLED %s', (_mode, applyBillingMode) => {
      beforeEach(async () => {
        applyBillingMode();
        await seedPendingInvite();
      });

      it('should give the trainer created by POST /auth/signup/invite a single ACTIVE BETA subscription', async () => {
        const { user } = await signupWithInvite({ code: INVITE_CODE, password: PASSWORD });

        expect(await onlySubscriptionOfUser(user.id)).toMatchObject({ tier: BETA, status: ACTIVE, trialEndsAt: null });
      });

      it('should give an existing user who redeems an invite (and becomes a trainer through it) a single ACTIVE BETA subscription', async () => {
        const user = await seedUser([]);

        await redeemInvite({ user, code: INVITE_CODE });

        expect(await onlySubscriptionOfUser(USER_ID)).toMatchObject({ tier: BETA, status: ACTIVE, trialEndsAt: null });
      });
    });

    describe('with PLATFORM_BILLING_ENABLED on (the beta stays closed, as before)', () => {
      beforeEach(async () => {
        enableBilling();
        await seedPendingInvite();
      });

      it('should leave the trainer created by POST /auth/signup/invite on FREE, with no trial', async () => {
        const { user } = await signupWithInvite({ code: INVITE_CODE, password: PASSWORD });

        expect(await onlySubscriptionOfUser(user.id)).toMatchObject({ tier: FREE, status: ACTIVE, trialEndsAt: null });
      });

      it('should leave an existing user who redeems an invite on FREE, with no trial', async () => {
        const user = await seedUser([]);

        await redeemInvite({ user, code: INVITE_CODE });

        expect(await onlySubscriptionOfUser(USER_ID)).toMatchObject({ tier: FREE, status: ACTIVE, trialEndsAt: null });
      });
    });
  });
});
