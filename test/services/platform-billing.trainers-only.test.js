import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    userPreferences: { upsert: vi.fn() },
    trainer: { findFirst: vi.fn(), findUnique: vi.fn(), create: vi.fn() },
    trainerStudent: { findFirst: vi.fn() },
    trainerInvite: { findFirst: vi.fn() },
    account: { findFirst: vi.fn() },
    platformSubscription: { create: vi.fn(), findUnique: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock('../../src/services/address-service.js', () => ({ getAddressByPostalCode: vi.fn() }));
vi.mock('../../src/services/trainer-onboarding-service.js', () => ({ maybeMarkProfileComplete: vi.fn() }));
vi.mock('../../src/services/trainer-example-routine-service.js', () => ({ seedExampleRoutine: vi.fn() }));
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerWelcomeEmail: vi.fn(), sendPatientInviteEmail: vi.fn(), sendExistingUserPatientInviteEmail: vi.fn() },
}));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({
  default: { resolveUrl: vi.fn(async () => null) },
}));
vi.mock('../../src/services/platform-plan-service.js', async (importOriginal) => {
  const original = await importOriginal();
  return Object.fromEntries(Object.keys(original).map((name) => [name, vi.fn()]));
});

import { prisma } from '../../src/db.js';
import * as planService from '../../src/services/platform-plan-service.js';
import { getUserProfileById } from '../../src/services/user-service.js';
import { acceptPatientInvite } from '../../src/services/patient-invite-response-service.js';
import { Roles } from '../../src/constants/roles.js';
import { PatientInviteStatus } from '../../src/constants/nutrition.js';
import { PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';

const USER_ID = 'user-nutri-1';
const TRAINER_ID = 'trainer-of-dual-role-1';
const NUTRITIONIST_ID = 'nutri-1';
const PATIENT_ID = 'patient-1';
const INVITE_ID = 'invite-1';
const PATIENT_EMAIL = 'patient@example.com';
const NOW = new Date('2027-01-10T15:00:00.000Z');
const TRAINER_PLAN = Object.freeze({
  tier: PLATFORM_PLAN_TIERS.FREE,
  status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
  billingEnabled: true,
});

// Builds the user row getUserProfileById reads, with the given roles and trainer relation.
function makeUser(roles, trainer) {
  return {
    id: USER_ID,
    email: 'professional@example.com',
    roles,
    status: 'active',
    firstName: 'Ana',
    lastName: 'Nutri',
    gender: 'female',
    birthDate: null,
    avatarUrl: null,
    trainer,
  };
}

// Builds a prisma stand-in for the patient invite acceptance whose plan tables record every access.
function makePatientPrisma() {
  const client = {
    account: { findFirst: vi.fn().mockResolvedValue({ id: 'account-1' }) },
    user: { findUnique: vi.fn().mockResolvedValue({ email: PATIENT_EMAIL, deletedAt: null }) },
    patientInvite: {
      findMany: vi.fn().mockResolvedValue([]),
      findFirst: vi.fn().mockResolvedValue({
        id: INVITE_ID,
        nutritionistId: NUTRITIONIST_ID,
        email: PATIENT_EMAIL,
        status: PatientInviteStatus.PENDING,
        createdAt: new Date(NOW.getTime() - DAY_MS),
        expiresAt: new Date(NOW.getTime() + DAY_MS),
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    nutritionistPatient: { upsert: vi.fn().mockResolvedValue({}) },
    platformSubscription: { findUnique: vi.fn(), findFirst: vi.fn() },
    trainerStudent: { count: vi.fn(), findMany: vi.fn() },
  };
  client.$transaction = vi.fn(async (callback) => callback(client));
  return client;
}

describe('platform billing applies to trainers only', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    enableBilling();
    prisma.account.findFirst.mockResolvedValue({ id: 'account-1' });
    prisma.trainerStudent.findFirst.mockResolvedValue(null);
    planService.buildPlatformPlanForMe.mockResolvedValue(TRAINER_PLAN);
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('/me profile', () => {
    it('should have no platformPlan for a nutritionist-only user', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser([Roles.NUTRITIONIST], null));

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile).not.toHaveProperty('platformPlan');
      expect(planService.buildPlatformPlanForMe).not.toHaveBeenCalled();
    });

    it('should build the platformPlan of a dual-role user from the trainer side only', async () => {
      prisma.user.findUnique.mockResolvedValue(makeUser([Roles.TRAINER, Roles.NUTRITIONIST], { id: TRAINER_ID }));

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile.platformPlan).toEqual(TRAINER_PLAN);
      expect(planService.buildPlatformPlanForMe).toHaveBeenCalledOnce();
      expect(planService.buildPlatformPlanForMe).toHaveBeenCalledWith(expect.anything(), TRAINER_ID);
    });
  });

  describe('linking a patient', () => {
    it('should link the patient without consulting any plan cap', async () => {
      const client = makePatientPrisma();

      await acceptPatientInvite(client, { patientId: PATIENT_ID, inviteId: INVITE_ID });

      expect(client.nutritionistPatient.upsert).toHaveBeenCalledOnce();
      for (const planFunction of Object.values(planService)) expect(planFunction).not.toHaveBeenCalled();
    });

    it('should not read the platform subscription or the student links of the professional', async () => {
      const client = makePatientPrisma();

      await acceptPatientInvite(client, { patientId: PATIENT_ID, inviteId: INVITE_ID });

      expect(client.platformSubscription.findUnique).not.toHaveBeenCalled();
      expect(client.platformSubscription.findFirst).not.toHaveBeenCalled();
      expect(client.trainerStudent.count).not.toHaveBeenCalled();
    });
  });
});
