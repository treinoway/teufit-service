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

const SP_E164 = '+5511999998888';
const SP_MASKED = '(11) 99999-8888';
const SP_DIGITS = '11999998888';
const SP_DIGITS_WITH_COUNTRY = '5511999998888';
const SP_E164_TRUNCATED_BY_OLD_MASK = '55119999988';
const RJ_E164 = '+5521988887777';
const RJ_DIGITS = '21988887777';
const SP_DIGITS_SHORTENED = '1199999';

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

describe('user-service: socials.whatsapp → phone mirror guard (old apps re-sending the stored whatsapp)', () => {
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

  describe('updateUserProfile when the incoming whatsapp is the stored one re-sent', () => {
    it('should leave the phone untouched when the old mask truncated a stored E.164 whatsapp', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_E164 }));

      await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: SP_E164_TRUNCATED_BY_OLD_MASK } });

      const data = savedUserData();
      expect(data).toMatchObject({ firstName: NEW_NAME });
      expect(data).not.toHaveProperty('phone');
    });

    it('should keep a phone set in the new app when the old app re-sends the masked whatsapp digits', async () => {
      useStoredUser(storedUser({ phone: RJ_E164, whatsapp: SP_MASKED }));

      const profile = await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect(savedUserData()).not.toHaveProperty('phone');
      expect(profile.phone).toBe(RJ_E164);
    });

    it('should leave a null phone untouched when the re-sent digits match the stored masked whatsapp', async () => {
      useStoredUser(storedUser({ phone: null, whatsapp: SP_MASKED }));

      await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect(savedUserData()).not.toHaveProperty('phone');
    });

    it('should leave the phone untouched when the incoming digits equal a stored E.164 whatsapp', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_E164 }));

      await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS_WITH_COUNTRY } });

      expect(savedUserData()).not.toHaveProperty('phone');
    });

    it('should still save the raw re-sent whatsapp on the socials row', async () => {
      useStoredUser(storedUser({ phone: RJ_E164, whatsapp: SP_MASKED }));

      await updateUserProfile(USER_ID, { firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect(JSON.stringify(savedUserData().socials)).toContain(JSON.stringify(SP_DIGITS));
    });
  });

  describe('updateUserProfile when the incoming whatsapp really changed', () => {
    it('should mirror a different number over the stored masked whatsapp', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_MASKED }));

      const profile = await updateUserProfile(USER_ID, { socials: { whatsapp: RJ_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: RJ_E164 });
      expect(profile.phone).toBe(RJ_E164);
    });

    it('should mirror a different number over a stored E.164 whatsapp', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_E164 }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: RJ_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: RJ_E164 });
    });

    it('should mirror and null an invalid prefix of a stored whatsapp that has no plus sign', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_MASKED }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: SP_DIGITS_SHORTENED } });

      expect(savedUserData()).toHaveProperty('phone', null);
    });
  });

  describe('updateUserProfile when no whatsapp is stored yet', () => {
    it.each([
      ['no socials row', undefined],
      ['a null stored whatsapp', null],
      ['an empty stored whatsapp', ''],
    ])('should mirror the normalized whatsapp with %s', async (_label, whatsapp) => {
      useStoredUser(storedUser({ phone: null, whatsapp }));

      const profile = await updateUserProfile(USER_ID, { socials: { whatsapp: SP_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: SP_E164 });
      expect(profile.phone).toBe(SP_E164);
    });
  });

  describe('updateUserProfile with an explicit phone key', () => {
    it('should save the explicit phone even when socials.whatsapp equals the stored one', async () => {
      useStoredUser(storedUser({ phone: SP_E164, whatsapp: SP_MASKED }));

      await updateUserProfile(USER_ID, { phone: RJ_E164, socials: { whatsapp: SP_DIGITS } });

      expect(savedUserData()).toMatchObject({ phone: RJ_E164 });
    });
  });
});
