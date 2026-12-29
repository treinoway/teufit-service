import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';
import { linkStudentByInvite } from '../helpers/link-student.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const PASSWORD = 'StrongPassw0rd!';
const STUDENT_PHONE = '+5511999998888';
const TRAINER_PHONE = '+5511977776666';
const SOCIALS_WHATSAPP = '(11) 91111-2222';
const ALREADY_COMPLETED_AT = new Date('2026-01-01T00:00:00.000Z');
const HTTP_OK = 200;
const HTTP_CREATED = 201;
const HTTP_ACCEPTED = 202;
const HTTP_NOT_FOUND = 404;

// Bearer header for an access token
function auth(token) {
  return { authorization: `Bearer ${token}` };
}

// Multipart body of a fake JPEG avatar upload
function avatarUpload(boundary) {
  return [
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="avatar.jpg"',
    'Content-Type: image/jpeg',
    '',
    Buffer.from('fake-jpeg-data').toString('binary'),
    `--${boundary}--`,
  ].join('\r\n');
}

e2eDescribe('e2e: phone of students for their trainer, and of trainers for the onboarding', () => {
  let app;
  let emailSeq = 0;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  async function createUser(prefix) {
    emailSeq += 1;
    const email = `e2e+${prefix}-${Date.now()}-${emailSeq}@example.com`;
    const res = await signupVerified(app, { payload: { email, password: PASSWORD } });
    expect(res.statusCode).toBe(HTTP_CREATED);
    const { user: { id: userId }, token: { accessToken } } = res.json();
    return { userId, email, accessToken };
  }

  async function createTrainer() {
    const user = await createUser('trainer');
    const becomeRes = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: auth(user.accessToken) });
    expect(becomeRes.statusCode).toBe(HTTP_OK);
    const trainer = await prisma.trainer.findUnique({ where: { userId: user.userId }, select: { id: true } });
    await provisionTrainerPlan(trainer.id);
    return { ...user, accessToken: becomeRes.json().token.accessToken, trainerId: trainer.id };
  }

  async function createLinkedStudent(trainer, profile) {
    const student = await createUser('student');
    const patchRes = await app.inject({ method: 'PATCH', url: '/me/profile', headers: auth(student.accessToken), payload: profile });
    expect(patchRes.statusCode).toBe(HTTP_OK);
    await linkStudentByInvite(app, { trainerToken: trainer.accessToken, email: student.email });
    return student;
  }

  function patchProfile(accessToken, payload) {
    return app.inject({ method: 'PATCH', url: '/me/profile', headers: auth(accessToken), payload });
  }

  async function uploadAvatar(accessToken) {
    const boundary = '----PhoneOnboardingBoundary';
    const res = await app.inject({
      method: 'POST',
      url: '/me/avatar',
      headers: { ...auth(accessToken), 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: avatarUpload(boundary),
    });
    expect(res.statusCode).toBe(HTTP_OK);
  }

  async function getOnboarding(accessToken) {
    const res = await app.inject({ method: 'GET', url: '/me?include=trainerOnboarding', headers: auth(accessToken) });
    expect(res.statusCode).toBe(HTTP_OK);
    return res.json().trainerOnboarding;
  }

  describe('GET /trainer/students', () => {
    it('should give each linked student users.phone or null, never the legacy socials whatsapp', async () => {
      const trainer = await createTrainer();
      const withPhone = await createLinkedStudent(trainer, { phone: STUDENT_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } });
      const socialsOnly = await createLinkedStudent(trainer, { firstName: 'Legado' });
      await prisma.socialNetwork.create({ data: { userId: socialsOnly.userId, whatsapp: SOCIALS_WHATSAPP } });
      const nothing = await createLinkedStudent(trainer, { firstName: 'Sem' });

      const res = await app.inject({ method: 'GET', url: '/trainer/students', headers: auth(trainer.accessToken) });

      expect(res.statusCode).toBe(HTTP_OK);
      const phoneById = Object.fromEntries(res.json().map((student) => [student.id, student.phone]));
      expect(phoneById).toEqual({
        [withPhone.userId]: STUDENT_PHONE,
        [socialsOnly.userId]: null,
        [nothing.userId]: null,
      });
    });
  });

  describe('GET /trainer/students/:studentId', () => {
    it('should return the phone of a linked student', async () => {
      const trainer = await createTrainer();
      const student = await createLinkedStudent(trainer, { phone: STUDENT_PHONE });

      const res = await app.inject({ method: 'GET', url: `/trainer/students/${student.userId}`, headers: auth(trainer.accessToken) });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().phone).toBe(STUDENT_PHONE);
    });

    it('should return the phone mirrored from the socials whatsapp an old app saved', async () => {
      const trainer = await createTrainer();
      const student = await createLinkedStudent(trainer, { socials: { whatsapp: SOCIALS_WHATSAPP } });

      const res = await app.inject({ method: 'GET', url: `/trainer/students/${student.userId}`, headers: auth(trainer.accessToken) });

      expect(res.json().phone).toBe('+5511911112222');
    });

    it('should return phone null for a linked student without any phone', async () => {
      const trainer = await createTrainer();
      const student = await createLinkedStudent(trainer, { firstName: 'Sem' });

      const res = await app.inject({ method: 'GET', url: `/trainer/students/${student.userId}`, headers: auth(trainer.accessToken) });

      expect(res.json()).toHaveProperty('phone', null);
    });

    it('should still answer 404 for a student with a phone who is not linked to the trainer', async () => {
      const trainer = await createTrainer();
      const stranger = await createUser('stranger');
      await patchProfile(stranger.accessToken, { phone: STUDENT_PHONE });

      const res = await app.inject({ method: 'GET', url: `/trainer/students/${stranger.userId}`, headers: auth(trainer.accessToken) });

      expect(res.statusCode).toBe(HTTP_NOT_FOUND);
      expect(res.body).not.toContain(STUDENT_PHONE);
    });
  });

  describe('the private phone stays out of other responses', () => {
    it('should not expose the trainer phone on GET /trainers', async () => {
      const trainer = await createTrainer();
      await patchProfile(trainer.accessToken, { phone: TRAINER_PHONE });
      const viewer = await createUser('viewer');

      const res = await app.inject({ method: 'GET', url: '/trainers', headers: auth(viewer.accessToken) });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().length).toBeGreaterThan(0);
      res.json().forEach((item) => expect(item).not.toHaveProperty('phone'));
      expect(res.body).not.toContain(TRAINER_PHONE);
    });

    it('should not expose the student phone on GET /trainer/students/search', async () => {
      const trainer = await createTrainer();
      const student = await createLinkedStudent(trainer, { firstName: 'Carolina', phone: STUDENT_PHONE });

      const res = await app.inject({ method: 'GET', url: '/trainer/students/search?q=carol', headers: auth(trainer.accessToken) });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().map((item) => item.id)).toContain(student.userId);
      res.json().forEach((item) => expect(item).not.toHaveProperty('phone'));
    });

    it('should not expose the student phone on POST /trainer/students', async () => {
      const trainer = await createTrainer();
      const student = await createUser('invitee');
      await patchProfile(student.accessToken, { phone: STUDENT_PHONE });

      const res = await app.inject({ method: 'POST', url: '/trainer/students', headers: auth(trainer.accessToken), payload: { email: student.email } });

      expect(res.statusCode).toBe(HTTP_ACCEPTED);
      expect(res.body).not.toContain(STUDENT_PHONE);
    });
  });

  describe('trainer profile milestone requires the phone', () => {
    async function trainerWithNameAndAvatar() {
      const trainer = await createTrainer();
      const namesRes = await app.inject({
        method: 'PATCH',
        url: '/trainer',
        headers: auth(trainer.accessToken),
        payload: { trainer: { firstName: 'Ana', lastName: 'Silva' } },
      });
      expect(namesRes.statusCode).toBe(HTTP_OK);
      await uploadAvatar(trainer.accessToken);
      return trainer;
    }

    it('should not complete the profile with name and avatar but no phone', async () => {
      const trainer = await trainerWithNameAndAvatar();

      const onboarding = await getOnboarding(trainer.accessToken);

      expect(onboarding.profileCompleted).toBe(false);
      expect(onboarding.profileCompletedAt).toBeNull();
    });

    it('should complete the profile once the phone is saved through PATCH /me/profile', async () => {
      const trainer = await trainerWithNameAndAvatar();

      const res = await patchProfile(trainer.accessToken, { phone: TRAINER_PHONE });

      expect(res.statusCode).toBe(HTTP_OK);
      const onboarding = await getOnboarding(trainer.accessToken);
      expect(onboarding.profileCompleted).toBe(true);
      expect(typeof onboarding.profileCompletedAt).toBe('string');
    });

    it('should keep an already completed profile completed when the trainer has no phone', async () => {
      const trainer = await trainerWithNameAndAvatar();
      await prisma.trainer.update({ where: { id: trainer.trainerId }, data: { profileCompletedAt: ALREADY_COMPLETED_AT } });

      await patchProfile(trainer.accessToken, { firstName: 'Ana Maria' });

      const onboarding = await getOnboarding(trainer.accessToken);
      expect(onboarding.profileCompleted).toBe(true);
      expect(onboarding.profileCompletedAt).toBe(ALREADY_COMPLETED_AT.toISOString());
    });
  });

  describe('account deletion', () => {
    it('should erase the phone of a student who deletes the account', async () => {
      const student = await createUser('leaver');
      await patchProfile(student.accessToken, { phone: STUDENT_PHONE });

      const res = await app.inject({ method: 'DELETE', url: '/me', headers: auth(student.accessToken) });

      expect(res.statusCode).toBeLessThan(300);
      const user = await prisma.user.findUnique({ where: { id: student.userId }, select: { phone: true, deletedAt: true } });
      expect(user.phone).toBeNull();
      expect(user.deletedAt).not.toBeNull();
    });
  });
});
