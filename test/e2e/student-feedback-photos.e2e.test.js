import 'dotenv/config';
import crypto from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';
import { prisma } from '../../src/db.js';
import {
  StudentFeedbackErrorCode,
  StudentFeedbackMessageCode,
  StudentFeedbackPillar,
  StudentFeedbackQuestionType,
  StudentFeedbackStatus,
} from '../../src/constants/student-feedback.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import {
  PHOTO_CONTENT_TYPE,
  PHOTO_KEY_PREFIX,
  PHOTO_MAX_SIZE_BYTES,
  PHOTO_UPLOAD_METHOD,
  POSES_IN_CAPTURE_ORDER,
  Pose,
  Source,
} from '../helpers/student-feedback-photo-world.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const DAY_MS = 86400000;
const PASSWORD = 'StrongPassw0rd!';
const CONFIG_URL = '/trainer/student-feedbacks/config';
const PENDING_URL = '/my/feedbacks/pending';
const DISABLED_S3_URL = 'https://example.com/disabled-s3-upload';
const DAYS_SINCE_LINK = 10;
const SCORE_VALUE = 8;
const STARS_VALUE = 4;
const OPEN_ANSWER_TEXT = 'Semana boa, só o sono que pesou';
const SIZE_BYTES = 734003;
const UNKNOWN_POSE = 'profile';
const POSE_LABELS = ptBR.categorical.studentFeedbackPhotoPose;
const PHOTO_CONTRACT_KEYS = ['pose', 'poseLabel', 'source', 'takenAt', 'url'];
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const STUDENT_NOT_FOUND_MESSAGE_CODE = 'student.notFound';
const FALLBACK_QUESTIONS = [
  { order: 1, text: 'Como foi tua adesão aos treinos?', type: StudentFeedbackQuestionType.SCORE, pillar: StudentFeedbackPillar.TRAINING_ADHERENCE, required: true },
  { order: 2, text: 'Como está teu sono?', type: StudentFeedbackQuestionType.STARS, pillar: StudentFeedbackPillar.SLEEP, required: true },
  { order: 3, text: 'Quer contar algo ao teu treinador?', type: StudentFeedbackQuestionType.OPEN, pillar: StudentFeedbackPillar.REPORT, required: false },
];

let counter = 0;

// Authorization header of a token
function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

// Signs a user up through the real flow and returns its id and access token
async function signUp(app, prefix) {
  counter += 1;
  const email = `e2e+${prefix}-${Date.now()}-${counter}@example.com`;
  const res = await signupVerified(app, { method: 'POST', url: '/auth/signup', payload: { email, password: PASSWORD } });
  expect(res.statusCode).toBe(201);
  const body = res.json();
  return { userId: body.user.id, token: body.token.accessToken };
}

// Signs a user up and turns it into a trainer
async function createTrainer(app) {
  const { userId, token } = await signUp(app, 'photos-trainer');
  const become = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: bearer(token) });
  expect(become.statusCode).toBe(200);
  const trainer = await prisma.trainer.findUnique({ where: { userId } });
  return { userId, trainerId: trainer.id, token: become.json().token.accessToken };
}

// Signs a student up and links it to the trainer ten days ago
async function createStudent(app, trainerId) {
  const student = await signUp(app, 'photos-student');
  await prisma.trainerStudent.create({ data: { trainerId, studentId: student.userId, createdAt: new Date(Date.now() - DAYS_SINCE_LINK * DAY_MS) } });
  return student;
}

// Makes sure a general template exists: the migration seeds it, but a cascading truncate may have removed it
async function ensureGeneralTemplate() {
  const existing = await prisma.studentFeedbackTemplate.findFirst({ where: { isGeneral: true } });
  if (existing) return;
  await prisma.studentFeedbackTemplate.create({
    data: { isGeneral: true, name: 'Padrão TeuFit', version: 1, questions: { create: FALLBACK_QUESTIONS } },
  });
}

// Saves a partial feedback config as the trainer and returns the response
function saveConfig(app, trainer, payload) {
  return app.inject({ method: 'PUT', url: CONFIG_URL, headers: bearer(trainer.token), payload });
}

// Turns the evolution photos of the trainer on or off
async function setPhotos(app, trainer, photosEnabled) {
  const res = await saveConfig(app, trainer, { photosEnabled });
  expect(res.statusCode).toBe(200);
}

// Sends an ad-hoc feedback to the student and returns its id
async function sendAdhoc(app, trainer, student) {
  const sent = await app.inject({ method: 'POST', url: `/trainer/students/${student.userId}/feedbacks`, headers: bearer(trainer.token) });
  expect(sent.statusCode).toBe(201);
  return sent.json().id;
}

// Reads one feedback as the student
function readFeedback(app, student, feedbackId) {
  return app.inject({ method: 'GET', url: `/my/feedbacks/${feedbackId}`, headers: bearer(student.token) });
}

// Reads the feedback history of the student as the trainer
function readHistory(app, trainer, studentId) {
  return app.inject({ method: 'GET', url: `/trainer/students/${studentId}/feedbacks`, headers: bearer(trainer.token) });
}

// Asks for an upload URL of a pose as the student
function requestUploadUrl(app, student, feedbackId, payload = {}) {
  return app.inject({
    method: 'POST',
    url: `/my/feedbacks/${feedbackId}/photos/upload-url`,
    headers: bearer(student.token),
    payload: { pose: Pose.FRONT, contentType: PHOTO_CONTENT_TYPE, sizeBytes: SIZE_BYTES, ...payload },
  });
}

// Attaches an uploaded key to a pose as the student
function attach(app, student, feedbackId, pose, payload) {
  return app.inject({ method: 'PUT', url: `/my/feedbacks/${feedbackId}/photos/${pose}`, headers: bearer(student.token), payload });
}

// Removes the photo of a pose as the student
function remove(app, student, feedbackId, pose) {
  return app.inject({ method: 'DELETE', url: `/my/feedbacks/${feedbackId}/photos/${pose}`, headers: bearer(student.token) });
}

// Gets an upload URL for the pose and attaches its key, as the app does after the PUT to storage; returns the key
async function uploadAndAttach(app, student, feedbackId, pose, source = Source.CAMERA) {
  const upload = await requestUploadUrl(app, student, feedbackId, { pose });
  expect(upload.statusCode).toBe(200);
  const { key } = upload.json();
  const attached = await attach(app, student, feedbackId, pose, { key, source });
  expect(attached.statusCode).toBe(200);
  return key;
}

// A key shaped like the ones the service issues for the request of a student
function keyUnder(studentId, feedbackId) {
  return `${PHOTO_KEY_PREFIX}${studentId}/${feedbackId}/${crypto.randomUUID()}.jpg`;
}

// A valid answer for a question, by its type
function answerFor(question) {
  if (question.type === StudentFeedbackQuestionType.SCORE) return { questionId: question.id, score: SCORE_VALUE };
  if (question.type === StudentFeedbackQuestionType.STARS) return { questionId: question.id, score: STARS_VALUE };
  return { questionId: question.id, text: OPEN_ANSWER_TEXT };
}

// Submits the feedback as the student with an answer to every question it shows and nothing else
async function submitAnswersOnly(app, student, feedbackId) {
  const shown = await readFeedback(app, student, feedbackId);
  const answers = shown.json().questions.map(answerFor);
  return app.inject({ method: 'POST', url: `/my/feedbacks/${feedbackId}/submit`, headers: bearer(student.token), payload: { answers } });
}

// The three photo calls of the student on a feedback, each with valid input
function photoCalls(app, student, feedbackId, ownerId = student.userId) {
  return [
    ['upload-url', () => requestUploadUrl(app, student, feedbackId)],
    ['attach', () => attach(app, student, feedbackId, Pose.FRONT, { key: keyUnder(ownerId, feedbackId), source: Source.CAMERA })],
    ['remove', () => remove(app, student, feedbackId, Pose.LEFT)],
  ];
}

// Asserts every photo call is refused with the status and the error of the given key, in the unified contract
async function expectEveryPhotoCallRefused(calls, key, status) {
  for (const [name, run] of calls) {
    const res = await run();
    expect(res.statusCode, name).toBe(status);
    expect(res.json(), name).toMatchObject({
      error: StudentFeedbackErrorCode[key],
      messageCode: StudentFeedbackMessageCode[key],
      message: expect.any(String),
    });
    expect(res.json(), name).toHaveProperty('details');
  }
}

// Asserts a photo of a response carries the contract fields for the pose and source
function expectPhoto(photo, pose, source) {
  expect(Object.keys(photo)).toEqual(expect.arrayContaining(PHOTO_CONTRACT_KEYS));
  expect(photo).toMatchObject({ pose, poseLabel: POSE_LABELS[pose], source, url: DISABLED_S3_URL });
  expect(Number.isNaN(Date.parse(photo.takenAt))).toBe(false);
}

e2eDescribe('e2e: student feedback photos', () => {
  let app;
  let trainer;
  let student;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    await ensureGeneralTemplate();
    trainer = await createTrainer(app);
    student = await createStudent(app, trainer.trainerId);
  });

  describe('trainer switch', () => {
    it('is off by default and is stored when the trainer turns it on', async () => {
      const before = await app.inject({ method: 'GET', url: CONFIG_URL, headers: bearer(trainer.token) });
      expect(before.json().photosEnabled).toBe(false);

      const saved = await saveConfig(app, trainer, { photosEnabled: true });
      expect(saved.statusCode).toBe(200);
      expect(saved.json().photosEnabled).toBe(true);

      const after = await app.inject({ method: 'GET', url: CONFIG_URL, headers: bearer(trainer.token) });
      expect(after.json().photosEnabled).toBe(true);
    });

    it('rejects a value that is not a boolean with 400 validation.failed', async () => {
      const res = await saveConfig(app, trainer, { photosEnabled: 'sometimes' });

      expect(res.statusCode).toBe(400);
      expect(res.json().messageCode).toBe(VALIDATION_MESSAGE_CODE);
    });

    it('is recorded on each request with the value it had when the request was sent', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);

      await setPhotos(app, trainer, false);

      const pending = await app.inject({ method: 'GET', url: PENDING_URL, headers: bearer(student.token) });
      expect(pending.json().feedback).toMatchObject({ id: feedbackId, requestsPhotos: true });
      expect((await readFeedback(app, student, feedbackId)).json().requestsPhotos).toBe(true);
    });
  });

  describe('end to end: photos from the questionnaire to the trainer history', () => {
    it('uploads, replaces, submits with answers only, shows the photos to the trainer and offers them as previous photos next time', async () => {
      await setPhotos(app, trainer, true);
      const firstId = await sendAdhoc(app, trainer, student);

      const opened = await readFeedback(app, student, firstId);
      expect(opened.statusCode).toBe(200);
      expect(opened.json()).toMatchObject({ requestsPhotos: true, photos: [], previousPhotos: [] });

      const upload = await requestUploadUrl(app, student, firstId, { pose: Pose.LEFT });
      expect(upload.statusCode).toBe(200);
      expect(upload.json()).toEqual({
        key: expect.stringMatching(new RegExp(`^${PHOTO_KEY_PREFIX}${student.userId}/${firstId}/[0-9a-f-]{36}\\.jpg$`)),
        uploadUrl: DISABLED_S3_URL,
        method: PHOTO_UPLOAD_METHOD,
        headers: { 'Content-Type': PHOTO_CONTENT_TYPE },
        expiresAt: expect.any(String),
      });
      expect(Date.parse(upload.json().expiresAt)).toBeGreaterThan(Date.now());

      const attachedLeft = await attach(app, student, firstId, Pose.LEFT, { key: upload.json().key, source: Source.CAMERA });
      expect(attachedLeft.statusCode).toBe(200);
      expectPhoto(attachedLeft.json(), Pose.LEFT, Source.CAMERA);

      await uploadAndAttach(app, student, firstId, Pose.FRONT, Source.CAMERA);
      await uploadAndAttach(app, student, firstId, Pose.FRONT, Source.GALLERY);

      const beforeSubmit = await readFeedback(app, student, firstId);
      expect(beforeSubmit.json().photos).toHaveLength(2);
      expectPhoto(beforeSubmit.json().photos[0], Pose.LEFT, Source.CAMERA);
      expectPhoto(beforeSubmit.json().photos[1], Pose.FRONT, Source.GALLERY);

      const hiddenFromTrainer = await readHistory(app, trainer, student.userId);
      expect(hiddenFromTrainer.json().feedbacks[0].photos).toEqual([]);

      const submitted = await submitAnswersOnly(app, student, firstId);
      expect(submitted.statusCode).toBe(200);

      const history = await readHistory(app, trainer, student.userId);
      expect(history.statusCode).toBe(200);
      const [feedback] = history.json().feedbacks;
      expect(feedback).toMatchObject({ id: firstId, status: StudentFeedbackStatus.ANSWERED });
      expect(feedback.photos).toHaveLength(2);
      expectPhoto(feedback.photos[0], Pose.LEFT, Source.CAMERA);
      expectPhoto(feedback.photos[1], Pose.FRONT, Source.GALLERY);

      const secondId = await sendAdhoc(app, trainer, student);
      const next = await readFeedback(app, student, secondId);
      expect(next.statusCode).toBe(200);
      expect(next.json()).toMatchObject({ requestsPhotos: true, photos: [] });
      expect(next.json().previousPhotos).toHaveLength(2);
      expectPhoto(next.json().previousPhotos[0], Pose.LEFT, Source.CAMERA);
      expectPhoto(next.json().previousPhotos[1], Pose.FRONT, Source.GALLERY);
      expect(next.json().previousPhotos[1].takenAt).toBe(feedback.photos[1].takenAt);
    });

    it('lists the photos in capture order whatever the order they were taken in', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);
      for (const pose of [...POSES_IN_CAPTURE_ORDER].reverse()) await uploadAndAttach(app, student, feedbackId, pose);

      const shown = await readFeedback(app, student, feedbackId);

      expect(shown.json().photos.map((photo) => photo.pose)).toEqual(POSES_IN_CAPTURE_ORDER);
    });

    it('removes the photo of a pose and answers 404 STUDENT_FEEDBACK_PHOTO_NOT_FOUND the second time', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);
      await uploadAndAttach(app, student, feedbackId, Pose.LEFT);
      await uploadAndAttach(app, student, feedbackId, Pose.BACK);

      const removed = await remove(app, student, feedbackId, Pose.LEFT);
      expect(removed.statusCode).toBe(204);
      expect(removed.body).toBe('');

      const shown = await readFeedback(app, student, feedbackId);
      expect(shown.json().photos.map((photo) => photo.pose)).toEqual([Pose.BACK]);

      const again = await remove(app, student, feedbackId, Pose.LEFT);
      expect(again.statusCode).toBe(404);
      expect(again.json()).toMatchObject({
        error: StudentFeedbackErrorCode.PHOTO_NOT_FOUND,
        messageCode: StudentFeedbackMessageCode.PHOTO_NOT_FOUND,
        message: expect.any(String),
      });
    });
  });

  describe('submit never requires photos', () => {
    it('accepts answers only on a request that asked for photos and gives the trainer an empty photo list', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);

      const submitted = await submitAnswersOnly(app, student, feedbackId);
      expect(submitted.statusCode).toBe(200);

      const history = await readHistory(app, trainer, student.userId);
      expect(history.json().feedbacks[0]).toMatchObject({ id: feedbackId, status: StudentFeedbackStatus.ANSWERED, photos: [] });
    });

    it('gives a feedback sent with the photos off an empty photo list', async () => {
      const feedbackId = await sendAdhoc(app, trainer, student);
      expect((await readFeedback(app, student, feedbackId)).json()).toMatchObject({ requestsPhotos: false, photos: [], previousPhotos: [] });

      const submitted = await submitAnswersOnly(app, student, feedbackId);
      expect(submitted.statusCode).toBe(200);

      const history = await readHistory(app, trainer, student.userId);
      expect(history.json().feedbacks[0].photos).toEqual([]);
    });
  });

  describe('requests that do not accept photos', () => {
    it('refuses every photo call on an answered request with 409 STUDENT_FEEDBACK_ALREADY_SUBMITTED', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);
      await uploadAndAttach(app, student, feedbackId, Pose.LEFT);
      expect((await submitAnswersOnly(app, student, feedbackId)).statusCode).toBe(200);

      await expectEveryPhotoCallRefused(photoCalls(app, student, feedbackId), 'ALREADY_SUBMITTED', 409);

      const history = await readHistory(app, trainer, student.userId);
      expect(history.json().feedbacks[0].photos.map((photo) => photo.pose)).toEqual([Pose.LEFT]);
    });

    it('refuses every photo call after the answer window with 409 STUDENT_FEEDBACK_EXPIRED', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);
      await uploadAndAttach(app, student, feedbackId, Pose.LEFT);
      await prisma.studentFeedbackRequest.update({ where: { id: feedbackId }, data: { expiresAt: new Date(Date.now() - DAY_MS) } });

      await expectEveryPhotoCallRefused(photoCalls(app, student, feedbackId), 'EXPIRED', 409);
    });

    it('refuses every photo call on the request of another student with 404 STUDENT_FEEDBACK_NOT_FOUND', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);
      await uploadAndAttach(app, student, feedbackId, Pose.LEFT);
      const intruder = await createStudent(app, trainer.trainerId);

      await expectEveryPhotoCallRefused(photoCalls(app, intruder, feedbackId, student.userId), 'NOT_FOUND', 404);

      expect((await readFeedback(app, student, feedbackId)).json().photos.map((photo) => photo.pose)).toEqual([Pose.LEFT]);
    });

    it('refuses every photo call on a request sent with the photos off with 409 STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED', async () => {
      const feedbackId = await sendAdhoc(app, trainer, student);
      await setPhotos(app, trainer, true);

      await expectEveryPhotoCallRefused(photoCalls(app, student, feedbackId), 'PHOTOS_NOT_REQUESTED', 409);
    });

    it('refuses the photo calls with an invalid token with 401', async () => {
      await setPhotos(app, trainer, true);
      const feedbackId = await sendAdhoc(app, trainer, student);

      for (const [name, run] of photoCalls(app, { token: 'aaa.bbb.ccc', userId: student.userId }, feedbackId)) {
        expect((await run()).statusCode, name).toBe(401);
      }
    });
  });

  describe('validation of the uploads', () => {
    let feedbackId;

    beforeEach(async () => {
      await setPhotos(app, trainer, true);
      feedbackId = await sendAdhoc(app, trainer, student);
    });

    it.each([
      ['a PNG', { contentType: 'image/png' }],
      ['one byte over 5 MB', { sizeBytes: PHOTO_MAX_SIZE_BYTES + 1 }],
      ['an empty file', { sizeBytes: 0 }],
      ['an unknown pose', { pose: UNKNOWN_POSE }],
    ])('rejects an upload URL for %s with 400 validation.failed', async (_scenario, payload) => {
      const res = await requestUploadUrl(app, student, feedbackId, payload);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: VALIDATION_MESSAGE_CODE, message: expect.any(String) });
    });

    it('issues an upload URL for a photo of exactly 5 MB', async () => {
      const res = await requestUploadUrl(app, student, feedbackId, { sizeBytes: PHOTO_MAX_SIZE_BYTES });

      expect(res.statusCode).toBe(200);
    });

    it('rejects an attach with an unknown source or pose with 400 validation.failed', async () => {
      const key = keyUnder(student.userId, feedbackId);

      const unknownSource = await attach(app, student, feedbackId, Pose.FRONT, { key, source: 'screenshot' });
      const unknownPose = await attach(app, student, feedbackId, UNKNOWN_POSE, { key, source: Source.CAMERA });

      expect(unknownSource.statusCode).toBe(400);
      expect(unknownSource.json().messageCode).toBe(VALIDATION_MESSAGE_CODE);
      expect(unknownPose.statusCode).toBe(400);
      expect(unknownPose.json().messageCode).toBe(VALIDATION_MESSAGE_CODE);
    });

    it('refuses a key outside the prefix of the request with 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY and stores nothing', async () => {
      const otherStudentId = crypto.randomUUID();
      const otherFeedbackId = crypto.randomUUID();
      const foreignKeys = [
        keyUnder(otherStudentId, otherFeedbackId),
        keyUnder(otherStudentId, feedbackId),
        keyUnder(student.userId, otherFeedbackId),
        `exercise-videos/${trainer.trainerId}/${crypto.randomUUID()}.mp4`,
        `${PHOTO_KEY_PREFIX}${student.userId}/${feedbackId}/../${otherFeedbackId}/${crypto.randomUUID()}.jpg`,
      ];

      for (const key of foreignKeys) {
        const res = await attach(app, student, feedbackId, Pose.FRONT, { key, source: Source.CAMERA });

        expect(res.statusCode, key).toBe(400);
        expect(res.json(), key).toMatchObject({
          error: StudentFeedbackErrorCode.PHOTO_INVALID_KEY,
          messageCode: StudentFeedbackMessageCode.PHOTO_INVALID_KEY,
          message: expect.any(String),
        });
        expect(res.json(), key).toHaveProperty('details');
      }
      expect((await readFeedback(app, student, feedbackId)).json().photos).toEqual([]);
    });
  });

  describe('trainer access to the photos', () => {
    let feedbackId;

    beforeEach(async () => {
      await setPhotos(app, trainer, true);
      feedbackId = await sendAdhoc(app, trainer, student);
      await uploadAndAttach(app, student, feedbackId, Pose.FRONT);
      expect((await submitAnswersOnly(app, student, feedbackId)).statusCode).toBe(200);
    });

    it('answers 404 without any photo data to a trainer that is not linked to the student', async () => {
      const stranger = await createTrainer(app);

      const res = await readHistory(app, stranger, student.userId);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: STUDENT_NOT_FOUND_MESSAGE_CODE, message: expect.any(String) });
      expect(res.json()).not.toHaveProperty('feedbacks');
      expect(res.body).not.toContain(PHOTO_KEY_PREFIX);
    });

    it('answers 404 to the trainer once the student is no longer linked', async () => {
      await prisma.trainerStudent.deleteMany({ where: { trainerId: trainer.trainerId, studentId: student.userId } });

      const res = await readHistory(app, trainer, student.userId);

      expect(res.statusCode).toBe(404);
      expect(res.json()).not.toHaveProperty('feedbacks');
    });

    it('never shows another trainer of the same student the photos sent to the first one', async () => {
      const secondTrainer = await createTrainer(app);
      await prisma.trainerStudent.create({ data: { trainerId: secondTrainer.trainerId, studentId: student.userId } });

      const res = await readHistory(app, secondTrainer, student.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json().feedbacks).toEqual([]);
    });

    it('does not offer the photos sent to one trainer as previous photos of a request of another trainer', async () => {
      const secondTrainer = await createTrainer(app);
      await prisma.trainerStudent.create({ data: { trainerId: secondTrainer.trainerId, studentId: student.userId } });
      await setPhotos(app, secondTrainer, true);
      const otherFeedbackId = await sendAdhoc(app, secondTrainer, student);

      const shown = await readFeedback(app, student, otherFeedbackId);

      expect(shown.json()).toMatchObject({ requestsPhotos: true, photos: [], previousPhotos: [] });
    });

    it('does not let a student read a feedback history', async () => {
      const res = await readHistory(app, student, student.userId);

      expect(res.statusCode).toBe(403);
    });
  });
});
