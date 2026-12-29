import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const PASSWORD = 'StrongPassw0rd!';
const NEW_NAME = 'Mariana';
const SP_E164 = '+5511999998888';
const SP_MASKED = '(11) 99999-8888';
const SP_DIGITS = '11999998888';
const SP_DIGITS_WITH_COUNTRY = '5511999998888';
const SP_E164_TRUNCATED_BY_OLD_MASK = '55119999988';
const RJ_E164 = '+5521988887777';
const RJ_DIGITS = '21988887777';
const HTTP_OK = 200;
const HTTP_CREATED = 201;

// Seeds the phone column and the legacy socials row directly, as an old app plus the backfill would have left them
async function seedPhoneAndWhatsapp(userId, { phone, whatsapp }) {
  await prisma.user.update({ where: { id: userId }, data: { phone } });
  if (whatsapp !== undefined) await prisma.socialNetwork.create({ data: { userId, whatsapp } });
}

e2eDescribe('e2e: PATCH /me/profile mirrors socials.whatsapp to phone only when it really changed', () => {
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
      payload: { email: `e2e+phone-mirror-${Date.now()}-${emailSeq}@example.com`, password: PASSWORD },
    });
    expect(res.statusCode).toBe(HTTP_CREATED);
    accessToken = res.json().token.accessToken;
    userId = res.json().user.id;
  });

  const patchProfile = (payload) => app.inject({
    method: 'PATCH',
    url: '/me/profile',
    headers: { authorization: `Bearer ${accessToken}` },
    payload,
  });
  const storedUser = () => prisma.user.findUnique({
    where: { id: userId },
    select: { firstName: true, phone: true, socials: { select: { whatsapp: true } } },
  });

  const seedStored = (stored) => seedPhoneAndWhatsapp(userId, stored);

  describe('an old app re-sending the stored whatsapp on a name-only save', () => {
    it('should keep the phone when the old mask truncated a stored E.164 whatsapp', async () => {
      await seedStored({ phone: SP_E164, whatsapp: SP_E164 });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_E164_TRUNCATED_BY_OLD_MASK } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SP_E164);
      const user = await storedUser();
      expect(user.firstName).toBe(NEW_NAME);
      expect(user.phone).toBe(SP_E164);
    });

    it('should keep a phone set in the new app when the masked whatsapp digits are re-sent', async () => {
      await seedStored({ phone: RJ_E164, whatsapp: SP_MASKED });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(RJ_E164);
      expect((await storedUser()).phone).toBe(RJ_E164);
    });

    it('should leave a null phone null when the re-sent digits match the stored masked whatsapp', async () => {
      await seedStored({ phone: null, whatsapp: SP_MASKED });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect((await storedUser()).phone).toBeNull();
    });

    it('should keep the phone when the incoming digits equal a stored E.164 whatsapp', async () => {
      await seedStored({ phone: SP_E164, whatsapp: SP_E164 });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS_WITH_COUNTRY } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect((await storedUser()).phone).toBe(SP_E164);
    });

    it('should still store the re-sent whatsapp raw on the socials row', async () => {
      await seedStored({ phone: RJ_E164, whatsapp: SP_MASKED });

      await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_DIGITS } });

      expect((await storedUser()).socials.whatsapp).toBe(SP_DIGITS);
    });
  });

  describe('a whatsapp that really changed', () => {
    it('should mirror a different number into the phone', async () => {
      await seedStored({ phone: SP_E164, whatsapp: SP_MASKED });

      const res = await patchProfile({ socials: { whatsapp: RJ_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(RJ_E164);
      expect((await storedUser()).phone).toBe(RJ_E164);
    });

    it('should mirror the whatsapp into the phone when no socials row exists yet', async () => {
      const res = await patchProfile({ socials: { whatsapp: SP_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SP_E164);
      expect((await storedUser()).phone).toBe(SP_E164);
    });
  });
});
