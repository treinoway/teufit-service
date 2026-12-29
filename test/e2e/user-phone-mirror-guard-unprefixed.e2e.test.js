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
const SP_STORED_WITH_COUNTRY_CODE = '5511999998888';
const SP_COUNTRY_CODE_CUT_BY_OLD_MASK = '55119999988';
const SP_STORED_WITH_TRUNK_ZERO = '011999998888';
const SP_TRUNK_ZERO_CUT_BY_OLD_MASK = '01199999888';
const RJ_E164 = '+5521988887777';
const RJ_DIGITS = '21988887777';
const HTTP_OK = 200;
const HTTP_CREATED = 201;

// Seeds the phone column and the legacy socials row directly, as an old app plus the backfill would have left them
async function seedPhoneAndWhatsapp(userId, { phone, whatsapp }) {
  await prisma.user.update({ where: { id: userId }, data: { phone } });
  await prisma.socialNetwork.create({ data: { userId, whatsapp } });
}

e2eDescribe('e2e: PATCH /me/profile does not mirror a stored whatsapp without "+" cut to 11 digits by the old mask', () => {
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
      payload: { email: `e2e+phone-mirror-unprefixed-${Date.now()}-${emailSeq}@example.com`, password: PASSWORD },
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

  describe('an old app re-sending the cut whatsapp on a name-only save', () => {
    it('should leave a null phone null when a stored country-code whatsapp comes back cut', async () => {
      await seedStored({ phone: null, whatsapp: SP_STORED_WITH_COUNTRY_CODE });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_COUNTRY_CODE_CUT_BY_OLD_MASK } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBeNull();
      const user = await storedUser();
      expect(user.firstName).toBe(NEW_NAME);
      expect(user.phone).toBeNull();
    });

    it('should keep the backfilled phone when a stored trunk-zero whatsapp comes back cut', async () => {
      await seedStored({ phone: SP_E164, whatsapp: SP_STORED_WITH_TRUNK_ZERO });

      const res = await patchProfile({ firstName: NEW_NAME, socials: { whatsapp: SP_TRUNK_ZERO_CUT_BY_OLD_MASK } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(SP_E164);
      expect((await storedUser()).phone).toBe(SP_E164);
    });
  });

  describe('a whatsapp that really changed', () => {
    it('should mirror a different number over a stored country-code whatsapp', async () => {
      await seedStored({ phone: null, whatsapp: SP_STORED_WITH_COUNTRY_CODE });

      const res = await patchProfile({ socials: { whatsapp: RJ_DIGITS } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(RJ_E164);
      expect((await storedUser()).phone).toBe(RJ_E164);
    });
  });
});
