import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const PASSWORD = 'StrongPassw0rd!';
const VALID_PHONE = '+5511999998888';
const OTHER_PHONE = '+5511988887777';
const SOCIALS_WHATSAPP = '(11) 91111-2222';
const SOCIALS_WHATSAPP_E164 = '+5511911112222';
const PHONE_PATTERN_CODE = 'validation.phone.pattern';
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_BAD_REQUEST = 400;

e2eDescribe('e2e: phone on GET /me and PATCH /me/profile', () => {
  let app;
  let accessToken;
  let userId;
  let emailSeq = 0;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    emailSeq += 1;
    const res = await signupVerified(app, {
      payload: { email: `e2e+phone-${Date.now()}-${emailSeq}@example.com`, password: PASSWORD },
    });
    expect(res.statusCode).toBe(HTTP_CREATED);
    accessToken = res.json().token.accessToken;
    userId = res.json().user.id;
  });

  const auth = () => ({ authorization: `Bearer ${accessToken}` });
  const patchProfile = (payload) => app.inject({ method: 'PATCH', url: '/me/profile', headers: auth(), payload });
  const getMe = (query = '') => app.inject({ method: 'GET', url: `/me${query}`, headers: auth() });
  const storedPhone = async () => (await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } })).phone;

  describe('saving a valid phone', () => {
    it('should answer 200 with the phone and return it on GET /me', async () => {
      const patchRes = await patchProfile({ phone: VALID_PHONE });

      expect(patchRes.statusCode).toBe(HTTP_OK);
      expect(patchRes.json().phone).toBe(VALID_PHONE);

      const meRes = await getMe();
      expect(meRes.statusCode).toBe(HTTP_OK);
      expect(meRes.json().phone).toBe(VALID_PHONE);
      expect(await storedPhone()).toBe(VALID_PHONE);
    });

    it('should accept an international phone', async () => {
      const res = await patchProfile({ phone: '+351912345678' });

      expect(res.statusCode).toBe(HTTP_OK);
      expect((await getMe()).json().phone).toBe('+351912345678');
    });

    it('should clear the phone when phone is null', async () => {
      await patchProfile({ phone: VALID_PHONE });

      const res = await patchProfile({ phone: null });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(await storedPhone()).toBeNull();
      expect((await getMe()).json()).toHaveProperty('phone', null);
    });
  });

  describe('rejecting a phone outside E.164', () => {
    it.each([
      ['digits without the plus', '11999998888'],
      ['spaces and dashes', '+55 11 99999-8888'],
      ['too few digits', '+55119'],
    ])('should answer 400 validation.phone.pattern for %s and keep the saved phone', async (_label, phone) => {
      await patchProfile({ phone: OTHER_PHONE });

      const res = await patchProfile({ phone });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      const body = res.json();
      expect(body).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed', message: expect.any(String) });
      expect(body.details).toEqual(expect.arrayContaining([
        expect.objectContaining({ field: 'phone', messageCode: PHONE_PATTERN_CODE }),
      ]));
      expect(await storedPhone()).toBe(OTHER_PHONE);
    });

    it('should not save the other fields of a request with an invalid phone', async () => {
      const res = await patchProfile({ firstName: 'Nunca', phone: '11999998888' });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      const user = await prisma.user.findUnique({ where: { id: userId }, select: { firstName: true, phone: true } });
      expect(user).toEqual({ firstName: null, phone: null });
    });
  });

  describe('mirroring socials.whatsapp sent by old apps', () => {
    it('should save the normalized whatsapp as the phone when the body has no phone key', async () => {
      const res = await patchProfile({ socials: { whatsapp: SOCIALS_WHATSAPP } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SOCIALS_WHATSAPP_E164);
      expect(await storedPhone()).toBe(SOCIALS_WHATSAPP_E164);
      const me = (await getMe()).json();
      expect(me.phone).toBe(SOCIALS_WHATSAPP_E164);
      expect(me).not.toHaveProperty('socials');
    });

    it('should save phone null when the whatsapp cannot be normalized', async () => {
      await patchProfile({ phone: OTHER_PHONE });

      await patchProfile({ socials: { whatsapp: '+55119' } });

      expect(await storedPhone()).toBeNull();
      expect((await getMe()).json()).toHaveProperty('phone', null);
    });

    it('should let the phone key win and keep socials.whatsapp raw', async () => {
      await patchProfile({ phone: OTHER_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } });

      const body = (await getMe('?include=socials')).json();

      expect(body.phone).toBe(OTHER_PHONE);
      expect(body.socials.whatsapp).toBe(SOCIALS_WHATSAPP);
    });

    it('should leave the phone alone when the body has neither phone nor socials.whatsapp', async () => {
      await patchProfile({ phone: OTHER_PHONE });

      await patchProfile({ firstName: 'Maria', socials: { instagram: '@maria' } });

      expect(await storedPhone()).toBe(OTHER_PHONE);
    });
  });

  describe('no read-time fallback on socials.whatsapp', () => {
    it('should return phone null after clearing it, even with an old whatsapp stored', async () => {
      await patchProfile({ socials: { whatsapp: SOCIALS_WHATSAPP } });

      const res = await patchProfile({ phone: null });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toHaveProperty('phone', null);
      expect((await getMe()).json()).toHaveProperty('phone', null);
      expect((await getMe('?include=socials')).json().socials.whatsapp).toBe(SOCIALS_WHATSAPP);
    });

    it('should return phone null for a user whose whatsapp was stored without going through the profile endpoint', async () => {
      await prisma.socialNetwork.create({ data: { userId, whatsapp: SOCIALS_WHATSAPP } });

      expect((await getMe()).json()).toHaveProperty('phone', null);
    });
  });
});
