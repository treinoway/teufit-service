import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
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
import { getUserProfileById, updateUserProfile } from '../../src/services/user-service.js';
import { Roles } from '../../src/constants/roles.js';
import { projectRow, scalarData } from '../helpers/prisma-select-projection.js';

const USER_ID = 'user-1';
const NEW_PHONE = '+5511999998888';
const STORED_PHONE = '+5511988887777';
const SOCIALS_WHATSAPP = '(11) 91111-2222';
const SOCIALS_WHATSAPP_E164 = '+5511911112222';

// Stored user row with every column and 1:1 relation the profile can read
function storedUser({ phone = null, socials = null, roles = [] } = {}) {
  return {
    id: USER_ID,
    email: 'user-1@example.com',
    roles,
    status: 'active',
    firstName: 'Maria',
    lastName: 'Souza',
    gender: null,
    birthDate: null,
    avatarUrl: null,
    deletedAt: null,
    phone,
    socials: socials ? { id: 'socials-1', instagram: null, x: null, threads: null, youtube: null, linkedin: null, facebook: null, ...socials } : null,
    address: null,
    preferences: null,
    trainer: roles.includes(Roles.TRAINER) ? { id: 'trainer-1', profileCompletedAt: null } : null,
  };
}

// Makes user reads and writes answer the stored row the way Prisma would for each select
function useStoredUser(row) {
  prisma.user.findUnique.mockImplementation(async (args) => projectRow(row, args));
  prisma.user.update.mockImplementation(async ({ data, select }) => projectRow({ ...row, ...scalarData(data) }, { select }));
}

describe('user-service: phone', () => {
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

  describe('getUserProfileById (GET /me)', () => {
    it('should return the stored phone at the top level without include=socials', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile.phone).toBe(STORED_PHONE);
    });

    it('should return phone null when only the legacy socials whatsapp is set (no read-time fallback)', async () => {
      useStoredUser(storedUser({ phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile).toHaveProperty('phone', null);
    });

    it('should return phone null when the user has neither phone nor socials', async () => {
      useStoredUser(storedUser());

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile).toHaveProperty('phone', null);
    });

    it('should not add the socials object when include=socials was not requested', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await getUserProfileById(USER_ID, []);

      expect(profile).not.toHaveProperty('socials');
    });

    it('should keep socials.whatsapp raw next to the stored phone with include=socials', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await getUserProfileById(USER_ID, ['socials']);

      expect(profile.phone).toBe(STORED_PHONE);
      expect(profile.socials.whatsapp).toBe(SOCIALS_WHATSAPP);
    });

    it('should keep phone null with include=socials when only the legacy whatsapp is set', async () => {
      useStoredUser(storedUser({ phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await getUserProfileById(USER_ID, ['socials']);

      expect(profile.phone).toBeNull();
      expect(profile.socials.whatsapp).toBe(SOCIALS_WHATSAPP);
    });
  });

  describe('updateUserProfile (PATCH /me/profile) with an explicit phone', () => {
    it('should save the phone on the user row', async () => {
      useStoredUser(storedUser());

      await updateUserProfile(USER_ID, { phone: NEW_PHONE });

      const [{ where, data }] = prisma.user.update.mock.calls[0];
      expect(where).toEqual({ id: USER_ID });
      expect(data).toMatchObject({ phone: NEW_PHONE });
    });

    it('should return the saved phone in the updated profile', async () => {
      useStoredUser(storedUser());

      const profile = await updateUserProfile(USER_ID, { phone: NEW_PHONE });

      expect(profile.phone).toBe(NEW_PHONE);
    });

    it('should clear the phone with phone null even when an old socials whatsapp stays stored', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }));

      const profile = await updateUserProfile(USER_ID, { phone: null });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toHaveProperty('phone', null);
      expect(profile.phone).toBeNull();
    });

    it('should let the phone key win over socials.whatsapp in the same body', async () => {
      useStoredUser(storedUser());

      const profile = await updateUserProfile(USER_ID, { phone: NEW_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toMatchObject({ phone: NEW_PHONE });
      expect(profile.phone).toBe(NEW_PHONE);
    });

    it('should not mirror socials.whatsapp when the body clears the phone', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE }));

      await updateUserProfile(USER_ID, { phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toHaveProperty('phone', null);
    });

    it('should not touch the phone when the body carries neither phone nor socials.whatsapp', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE }));

      await updateUserProfile(USER_ID, { firstName: 'Mariana', socials: { instagram: '@mariana' } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).not.toHaveProperty('phone');
    });

    it('should check the trainer profile milestone after saving the phone of a trainer', async () => {
      useStoredUser(storedUser({ roles: [Roles.TRAINER] }));

      await updateUserProfile(USER_ID, { phone: NEW_PHONE });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toMatchObject({ phone: NEW_PHONE });
      expect(maybeMarkProfileComplete).toHaveBeenCalledWith(expect.objectContaining({ userId: USER_ID }));
      const [savedAt] = prisma.user.update.mock.invocationCallOrder;
      const [checkedAt] = maybeMarkProfileComplete.mock.invocationCallOrder;
      expect(savedAt).toBeLessThan(checkedAt);
    });
  });

  describe('updateUserProfile (PATCH /me/profile) mirroring socials.whatsapp of old apps', () => {
    it.each([
      ['a masked Brazilian mobile', SOCIALS_WHATSAPP, SOCIALS_WHATSAPP_E164],
      ['bare Brazilian digits', '11999998888', NEW_PHONE],
      ['an international number', '+351912345678', '+351912345678'],
    ])('should save the normalized whatsapp as the phone for %s', async (_label, whatsapp, expected) => {
      useStoredUser(storedUser());

      const profile = await updateUserProfile(USER_ID, { socials: { whatsapp } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toMatchObject({ phone: expected });
      expect(profile.phone).toBe(expected);
    });

    it.each([
      ['a truncated number', '+55119'],
      ['letters', 'abc'],
      ['an empty string', ''],
    ])('should save phone null for %s', async (_label, whatsapp) => {
      useStoredUser(storedUser({ phone: STORED_PHONE }));

      const profile = await updateUserProfile(USER_ID, { socials: { whatsapp } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toHaveProperty('phone', null);
      expect(profile.phone).toBeNull();
    });

    it('should replace a stored phone with the new normalized whatsapp', async () => {
      useStoredUser(storedUser({ phone: STORED_PHONE }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: SOCIALS_WHATSAPP } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toMatchObject({ phone: SOCIALS_WHATSAPP_E164 });
    });

    it('should still store the raw whatsapp on the socials row', async () => {
      useStoredUser(storedUser());

      await updateUserProfile(USER_ID, { socials: { whatsapp: SOCIALS_WHATSAPP } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(JSON.stringify(data.socials)).toContain(JSON.stringify(SOCIALS_WHATSAPP));
    });

    it('should check the trainer profile milestone after mirroring the whatsapp of a trainer', async () => {
      useStoredUser(storedUser({ roles: [Roles.TRAINER] }));

      await updateUserProfile(USER_ID, { socials: { whatsapp: SOCIALS_WHATSAPP } });

      const [{ data }] = prisma.user.update.mock.calls[0];
      expect(data).toMatchObject({ phone: SOCIALS_WHATSAPP_E164 });
      const [savedAt] = prisma.user.update.mock.invocationCallOrder;
      const [checkedAt] = maybeMarkProfileComplete.mock.invocationCallOrder;
      expect(savedAt).toBeLessThan(checkedAt);
    });
  });
});
