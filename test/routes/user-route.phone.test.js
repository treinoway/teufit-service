import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    trainerInvite: { findFirst: vi.fn() },
    refreshToken: { create: vi.fn() },
  },
}));

vi.mock('../../src/services/user-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getUserProfileById: vi.fn(),
  updateUserProfile: vi.fn(),
}));

import { setupApp } from '../helpers/setup-app.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { getUserProfileById, updateUserProfile } from '../../src/services/user-service.js';

const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const USER_EMAIL = 'phone.user@example.com';
const VALID_PHONE = '+5511999998888';
const PHONE_PATTERN_CODE = 'validation.phone.pattern';
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_FAILED = 'validation.failed';
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;

// Profile the mocked service answers, with the given phone
function profileWith(phone) {
  return {
    id: USER_ID,
    email: USER_EMAIL,
    roles: [],
    status: UserStatus.ACTIVE,
    firstName: 'Maria',
    lastName: 'Souza',
    gender: null,
    birthDate: null,
    avatarUrl: null,
    hasActiveTrainer: false,
    betaAccess: true,
    emailVerified: true,
    phone,
  };
}

describe('user-route: phone on GET /me and PATCH /me/profile', () => {
  let app;
  let accessToken;

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
    accessToken = app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles: [], status: UserStatus.ACTIVE });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    updateUserProfile.mockImplementation(async (_userId, body) => profileWith(body.phone ?? null));
    getUserProfileById.mockResolvedValue(profileWith(VALID_PHONE));
  });

  const patchProfile = (payload) => app.inject({
    method: 'PATCH',
    url: '/me/profile',
    headers: { authorization: `Bearer ${accessToken}` },
    payload,
  });

  describe('PATCH /me/profile with a valid phone', () => {
    it('should answer 200 with the phone in the response', async () => {
      const res = await patchProfile({ phone: VALID_PHONE });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(VALID_PHONE);
    });

    it('should hand the phone to the service', async () => {
      await patchProfile({ phone: VALID_PHONE });

      expect(updateUserProfile).toHaveBeenCalledExactlyOnceWith(USER_ID, { phone: VALID_PHONE });
    });

    it('should accept phone null to clear it and hand null to the service', async () => {
      const res = await patchProfile({ phone: null });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(updateUserProfile).toHaveBeenCalledExactlyOnceWith(USER_ID, { phone: null });
      expect(res.json()).toHaveProperty('phone', null);
    });

    it('should accept an international phone', async () => {
      const res = await patchProfile({ phone: '+351912345678' });

      expect(res.statusCode).toBe(HTTP_OK);
    });
  });

  describe('PATCH /me/profile with a phone outside E.164', () => {
    it.each([
      ['digits without the plus', '11999998888'],
      ['spaces and dashes', '+55 11 99999-8888'],
      ['too few digits', '+55119'],
      ['a zero after the plus', '+0511999998888'],
      ['more than 15 digits', '+1234567890123456'],
      ['an empty string', ''],
    ])('should answer 400 validation.phone.pattern for %s and save nothing', async (_label, phone) => {
      const res = await patchProfile({ phone });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      const body = res.json();
      expect(body).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_FAILED, message: expect.any(String) });
      expect(body.details).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'phone', messageCode: PHONE_PATTERN_CODE }),
      ]));
      expect(updateUserProfile).not.toHaveBeenCalled();
    });

    it('should answer 400 for a phone that is not a string and save nothing', async () => {
      const res = await patchProfile({ phone: { number: VALID_PHONE } });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json().error).toBe(VALIDATION_ERROR);
      expect(updateUserProfile).not.toHaveBeenCalled();
    });
  });

  describe('GET /me', () => {
    it('should return the phone at the top level without include', async () => {
      const res = await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${accessToken}` } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(VALID_PHONE);
    });

    it('should return phone null when the user has no phone', async () => {
      getUserProfileById.mockResolvedValue(profileWith(null));

      const res = await app.inject({ method: 'GET', url: '/me', headers: { authorization: `Bearer ${accessToken}` } });

      expect(res.json()).toHaveProperty('phone', null);
    });
  });
});
