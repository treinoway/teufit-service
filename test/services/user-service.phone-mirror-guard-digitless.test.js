import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    socialNetwork: { findUnique: vi.fn(), findFirst: vi.fn() },
    trainer: { findUnique: vi.fn() },
    trainerStudent: { findFirst: vi.fn() },
    trainerInvite: { findFirst: vi.fn() },
    account: { findFirst: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('../../src/services/address-service.js', () => ({
  getAddressByPostalCode: vi.fn(),
}));

vi.mock('../../src/services/trainer-onboarding-service.js', () => ({
  maybeMarkProfileComplete: vi.fn(),
}));

vi.mock('../../src/services/trainer-example-routine-service.js', () => ({
  seedExampleRoutine: vi.fn(),
}));

vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendTrainerWelcomeEmail: vi.fn() },
}));

vi.mock('../../src/services/platform-plan-service.js', () => ({
  buildPlatformPlanForMe: vi.fn(),
}));

import { prisma } from '../../src/db.js';
import { maybeMarkProfileComplete } from '../../src/services/trainer-onboarding-service.js';
import { buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { updateUserProfile } from '../../src/services/user-service.js';
import { projectRow, scalarData } from '../helpers/prisma-select-projection.js';

const USER_ID = 'user-1';
const NEW_NAME = 'Mariana';

const STORED_NOT_APPLICABLE = 'n/a';
const STORED_DASH = '-';
const OLD_APP_MASKED_DIGITLESS = '';
const EMPTY_WHATSAPP = '';
const SP_E164 = '+5511999998888';
const SP_DIGITS = '11999998888';
const RJ_E164 = '+5521988887777';
const RJ_DIGITS = '21988887777';

// Stored user row with every column and 1:1 relation the profile update can read
function storedUser({ phone = null, whatsapp } = {}) {
  const socials = whatsapp === undefined
    ? null
    : { id: 'socials-1', userId: USER_ID, instagram: null, whatsapp, x: null, threads: null, youtube: null, linkedin: null, facebook: null };
  return {
    id: USER_ID,
    email: 'user-1@example.com',
    roles: [],
    status: 'active',
    firstName: 'Maria',
    lastName: 'Souza',
    gender: null,
    birthDate: null,
    avatarUrl: null,
    deletedAt: null,
    phone,
    socials,
    address: null,
    preferences: null,
    trainer: null,
  };
}

// Makes user and socials reads/writes answer the stored row the way Prisma would for each select
function useStoredUser(row) {
  prisma.user.findUnique.mockImplementation(async (args) => projectRow(row, args));
  prisma.user.update.mockImplementation(async ({ data, select }) => projectRow({ ...row, ...scalarData(data) }, { select }));
  prisma.socialNetwork.findUnique.mockImplementation(async (args) => projectRow(row.socials, args));
  prisma.socialNetwork.findFirst.mockImplementation(async (args) => projectRow(row.socials, args));
}

// Data object of the single user.update call made by updateUserProfile
function savedUserData() {
  expect(prisma.user.update).toHaveBeenCalledTimes(1);
  return prisma.user.update.mock.calls[0][0].data;
}

describe('user-service: socials.whatsapp → phone mirror guard for a stored whatsapp without digits (resolvePhoneUpdate)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.trainerStudent.findFirst.mockResolvedValue(null);
    prisma.trainerInvite.findFirst.mockResolvedValue(null);
    prisma.trainer.findUnique.mockResolvedValue(null);
    prisma.account.findFirst.mockResolvedValue(null);
    prisma.$transaction.mockImplementation(async (work) => work(prisma));
    maybeMarkProfileComplete.mockResolvedValue(undefined);
    buildPlatformPlanForMe.mockResolvedValue(undefined);
  });

  describe('updateUserProfile when an old app re-sends a digitless stored whatsapp masked to ""', () => {
    it('should keep a phone set elsewhere when the stored whatsapp is "n/a" and the body sends ""', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: STORED_NOT_APPLICABLE }));

      const profile = await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: OLD_APP_MASKED_DIGITLESS } });

      const data = savedUserData();
      expect(data).toMatchObject({ firstName: NEW_NAME });
      expect(data).not.toHaveProperty('phone');
      expect(profile.phone).toBe(SP_E164);
    });

    it.each([
      ['an empty whatsapp', OLD_APP_MASKED_DIGITLESS],
      ['another digitless whatsapp', STORED_NOT_APPLICABLE],
    ])('should not write the phone when the stored whatsapp is "-" and the body sends %s', async (_label, incoming) => {
      useStoredUser(storedUser({ phone: null, whatsapp: STORED_DASH }));

      await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: incoming } });

      expect(savedUserData()).not.toHaveProperty('phone');
    });
  });

  describe('updateUserProfile when the whatsapp really changed', () => {
    it('should mirror a real number typed over a digitless stored whatsapp', async () => {
      useStoredUser(storedUser({ phone: null, whatsapp: STORED_NOT_APPLICABLE }));

      const profile = await updateUserProfile(USER_ID, { socials: { whatsapp: RJ_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: RJ_E164 });
      expect(profile.phone).toBe(RJ_E164);
    });

    it('should mirror null when a stored whatsapp with digits is cleared to ""', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_E164 }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: EMPTY_WHATSAPP } });

      expect(savedUserData()).toHaveProperty('phone', null);
    });

    it('should mirror a number typed over an empty stored whatsapp', async () => {
      useStoredUser(storedUser({ phone: null, whatsapp: EMPTY_WHATSAPP }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: SP_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: SP_E164 });
    });
  });
});
