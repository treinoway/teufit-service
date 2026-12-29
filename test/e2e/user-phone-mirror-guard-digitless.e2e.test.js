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
const STORED_NOT_APPLICABLE = 'n/a';
const STORED_DASH = '-';
const OLD_APP_MASKED_DIGITLESS = '';
const EMPTY_WHATSAPP = '';
const SP_E164 = '+5511999998888';
const SP_DIGITS = '11999998888';
const RJ_E164 = '+5521988887777';
const RJ_DIGITS = '21988887777';
const HTTP_OK = 200;
const HTTP_CREATED = 201;

// Seeds the phone column and the legacy socials row directly, as an old app plus the backfill would have left them
async function seedPhoneAndWhatsapp(userId, { phone, whatsapp }) {
  await prisma.user.update({ where: { id: userId }, data: { phone } });
  await prisma.socialNetwork.create({ data: { userId, whatsapp } });
}

e2eDescribe('e2e: PATCH /me/profile does not wipe the phone when an old app re-sends a digitless stored whatsapp as ""', () => {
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
      payload: { email: `e2e+phone-mirror-digitless-${Date.now()}-${emailSeq}@example.com`, password: PASSWORD },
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

  describe('an old app re-sending a digitless whatsapp on a name-only save', () => {
    it('should keep a phone set elsewhere when the stored whatsapp is "n/a"', async () => {
      await seedStored({ phone: SP_E164, whatsapp: STORED_NOT_APPLICABLE });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: OLD_APP_MASKED_DIGITLESS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SP_E164);
      const user = await storedUser();
      expect(user.firstName).toBe(NEW_NAME);
      expect(user.phone).toBe(SP_E164);
    });

    it('should leave a null phone null when the stored whatsapp is "-"', async () => {
      await seedStored({ phone: null, whatsapp: STORED_DASH });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: OLD_APP_MASKED_DIGITLESS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBeNull();
      expect((await storedUser()).phone).toBeNull();
    });
  });

  describe('a whatsapp that really changed', () => {
    it('should mirror a real number typed over a digitless stored whatsapp', async () => {
      await seedStored({ phone: null, whatsapp: STORED_NOT_APPLICABLE });

      const res = await patchProfile({ socials: { whatsapp: RJ_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(RJ_E164);
      expect((await storedUser()).phone).toBe(RJ_E164);
    });

    it('should clear the phone when a stored whatsapp with digits is cleared to ""', async () => {
      await seedStored({ phone: SP_E164, whatsapp: SP_E164 });

      const res = await patchProfile({ socials: { whatsapp: EMPTY_WHATSAPP } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBeNull();
      expect((await storedUser()).phone).toBeNull();
    });

    it('should mirror a number typed over an empty stored whatsapp', async () => {
      await seedStored({ phone: null, whatsapp: EMPTY_WHATSAPP });

      const res = await patchProfile({ socials: { whatsapp: SP_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SP_E164);
      expect((await storedUser()).phone).toBe(SP_E164);
    });
  });
});
