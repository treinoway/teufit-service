import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: { $disconnect: vi.fn(), trainer: { findUnique: vi.fn() } },
}));

vi.mock('../../src/services/student-feedback-student-service.js', () => ({
  getFeedback: vi.fn(),
  getPendingFeedback: vi.fn(),
  saveDraft: vi.fn(),
  submitFeedback: vi.fn(),
}));

vi.mock('../../src/services/student-feedback-trainer-service.js', () => ({
  countUnread: vi.fn(),
  getStudentHistory: vi.fn(),
  listInbox: vi.fn(),
  markAsRead: vi.fn(),
  sendAdhocFeedback: vi.fn(),
}));

vi.mock('../../src/services/student-feedback-config-service.js', () => ({
  getConfig: vi.fn(),
  getMilestoneTemplates: vi.fn(),
  updateConfig: vi.fn(),
  updateMilestoneTemplates: vi.fn(),
}));

import { buildServer } from '../../api/server.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { prisma } from '../../src/db.js';
import { Roles } from '../../src/constants/roles.js';
import { NotFoundAppError } from '../../src/errors/app-error.js';
import { StudentFeedbackBand, StudentFeedbackMilestone, StudentFeedbackStatus } from '../../src/constants/student-feedback.js';
import enUS from '../../src/i18n/locales/en-US.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import { getConfig, updateConfig } from '../../src/services/student-feedback-config-service.js';
import { getFeedback, getPendingFeedback, submitFeedback } from '../../src/services/student-feedback-student-service.js';
import { getStudentHistory } from '../../src/services/student-feedback-trainer-service.js';
import { PHOTO_READ_URL_EXPIRES_SECONDS, Pose, Source } from '../helpers/student-feedback-photo-world.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TRAINER_ID = '22222222-2222-4222-8222-222222222222';
const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const FEEDBACK_ID = '44444444-4444-4444-8444-444444444444';
const EARLIER_FEEDBACK_ID = '55555555-5555-4555-8555-555555555555';
const QUESTION_ID = '66666666-6666-4666-8666-666666666666';
const SENT_AT = '2026-11-08T12:00:00.000Z';
const EXPIRES_AT = '2026-11-11T12:00:00.000Z';
const SUBMITTED_AT = '2026-11-08T19:00:00.000Z';
const TAKEN_AT = '2026-11-08T18:00:00.000Z';
const TAKEN_BEFORE = '2026-10-11T18:00:00.000Z';
const POSE_NAMESPACE = 'studentFeedbackPhotoPose';
const PHOTO_CONTRACT_KEYS = ['pose', 'poseLabel', 'source', 'takenAt', 'url'];
const CONFIG = Object.freeze({ autoSendEnabled: true, d7: true, d15: true, d21: true, d30: true, recurring: true, responseWindowDays: 3 });
const LANGUAGE_HEADER = 'app-language';
const ENGLISH = 'en-US';

// Booting the whole server cold (imports of every route and plugin) can take far longer than the 10 s default hook timeout on a loaded machine
const SERVER_LIFECYCLE_TIMEOUT_MS = 120000;

const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const PENDING_URL = '/my/feedbacks/pending';
const FEEDBACK_URL = `/my/feedbacks/${FEEDBACK_ID}`;
const SUBMIT_URL = `${FEEDBACK_URL}/submit`;
const CONFIG_URL = '/trainer/student-feedbacks/config';
const HISTORY_URL = `/trainer/students/${STUDENT_ID}/feedbacks`;

let app = null;
let studentToken = null;
let trainerToken = null;

// Storage key of a photo of a feedback of the student
function keyOf(feedbackId, name) {
  return `feedback-photos/${STUDENT_ID}/${feedbackId}/${name}.jpg`;
}

// Signed URL the storage stand-in gives for a key and an expiry
function signedUrl(key, expiresIn) {
  return `https://bucket.example/${key}?expires=${expiresIn}`;
}

// A photo as the services return it: pose, storage key, source and the instant it was attached
function storedPhoto(pose, feedbackId = FEEDBACK_ID, overrides = {}) {
  return { pose, fileKey: keyOf(feedbackId, pose), source: Source.CAMERA, takenAt: TAKEN_AT, ...overrides };
}

// The contract fields of a photo as the route sends it in the given locale: label and one-hour signed URL included
function expectedPhoto(photo, locale = ptBR) {
  return {
    pose: photo.pose,
    poseLabel: locale.categorical[POSE_NAMESPACE][photo.pose],
    url: signedUrl(photo.fileKey, PHOTO_READ_URL_EXPIRES_SECONDS),
    source: photo.source,
    takenAt: photo.takenAt,
  };
}

// Header of a feedback as the student service returns it
function buildHeader(overrides = {}) {
  return {
    id: FEEDBACK_ID,
    milestone: StudentFeedbackMilestone.D15,
    title: 'Padrão TeuFit',
    trainer: { name: 'Bruno Lima', avatarUrl: null },
    questionCount: 1,
    estimatedMinutes: 1,
    expiresAt: EXPIRES_AT,
    daysLeft: 3,
    ...overrides,
  };
}

// One feedback of the student as the student service returns it
function buildDetail(overrides = {}) {
  return { ...buildHeader(), status: StudentFeedbackStatus.PENDING, questions: [], answers: [], requestsPhotos: true, photos: [], previousPhotos: [], ...overrides };
}

// One answered feedback of the history as the trainer service returns it
function buildHistoryFeedback(overrides = {}) {
  return {
    id: FEEDBACK_ID,
    milestone: StudentFeedbackMilestone.D15,
    status: StudentFeedbackStatus.ANSWERED,
    sentAt: SENT_AT,
    expiresAt: EXPIRES_AT,
    submittedAt: SUBMITTED_AT,
    readAt: null,
    overallIndex: 80,
    band: StudentFeedbackBand.GOOD,
    pillars: [],
    openAnswers: [],
    photos: [],
    ...overrides,
  };
}

// History as the trainer service returns it
function buildHistory(feedbacks) {
  return { student: { id: STUDENT_ID, name: 'Ana Souza', avatarUrl: null }, hasPending: false, autoSend: { enabled: false, next: null }, feedbacks };
}

// Sends a request with the token and the optional language
function call(method, url, token, { payload, language } = {}) {
  const headers = { authorization: `Bearer ${token}`, ...(language ? { [LANGUAGE_HEADER]: language } : {}) };
  return app.inject({ method, url, headers, payload });
}

beforeAll(async () => {
  app = await buildServer({ logger: false, adminDb: { $disconnect: vi.fn() } });
  await app.ready();
  studentToken = app.jwt.sign({ sub: USER_ID, email: 'student@example.com', roles: [] });
  trainerToken = app.jwt.sign({ sub: USER_ID, email: 'trainer@example.com', roles: [Roles.TRAINER] });
}, SERVER_LIFECYCLE_TIMEOUT_MS);

afterAll(async () => {
  await app?.close().catch(() => {});
}, SERVER_LIFECYCLE_TIMEOUT_MS);

beforeEach(() => {
  prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID });
  vi.spyOn(s3BucketHandler, 'resolveUrl').mockImplementation(async (key, expiresIn) => (key ? signedUrl(key, expiresIn) : null));
});

describe('student feedback photos in the read responses', () => {
  describe('GET /my/feedbacks/pending', () => {
    it.each([true, false])('should expose requestsPhotos %s on the pending feedback', async (requestsPhotos) => {
      getPendingFeedback.mockResolvedValue({ feedback: buildHeader({ requestsPhotos }) });

      const res = await call('GET', PENDING_URL, studentToken);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().feedback.requestsPhotos).toBe(requestsPhotos);
    });

    it('should keep every field the pending feedback had before', async () => {
      getPendingFeedback.mockResolvedValue({ feedback: buildHeader({ requestsPhotos: true }) });

      const res = await call('GET', PENDING_URL, studentToken);

      expect(res.json().feedback).toMatchObject({
        ...buildHeader(),
        milestoneLabel: ptBR.categorical.studentFeedbackMilestone[StudentFeedbackMilestone.D15],
      });
    });

    it('should keep answering a null feedback when there is none', async () => {
      getPendingFeedback.mockResolvedValue({ feedback: null });

      const res = await call('GET', PENDING_URL, studentToken);

      expect(res.json()).toEqual({ feedback: null });
    });
  });

  describe('GET /my/feedbacks/:id', () => {
    it.each([true, false])('should expose requestsPhotos %s', async (requestsPhotos) => {
      getFeedback.mockResolvedValue(buildDetail({ requestsPhotos }));

      const res = await call('GET', FEEDBACK_URL, studentToken);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json().requestsPhotos).toBe(requestsPhotos);
    });

    it('should expose empty photo lists while nothing was attached', async () => {
      getFeedback.mockResolvedValue(buildDetail());

      const res = await call('GET', FEEDBACK_URL, studentToken);

      expect(res.json()).toMatchObject({ photos: [], previousPhotos: [] });
    });

    it('should expose each attached photo with pose, pt-BR label, signed URL, source and takenAt', async () => {
      const photos = [storedPhoto(Pose.LEFT), storedPhoto(Pose.FREE, FEEDBACK_ID, { source: Source.GALLERY })];
      getFeedback.mockResolvedValue(buildDetail({ photos }));

      const res = await call('GET', FEEDBACK_URL, studentToken);

      expect(res.json().photos).toHaveLength(photos.length);
      res.json().photos.forEach((photo, index) => expect(photo).toMatchObject(expectedPhoto(photos[index])));
      expect(Object.keys(res.json().photos[0])).toEqual(expect.arrayContaining(PHOTO_CONTRACT_KEYS));
    });

    it('should expose the previous photos with the same fields', async () => {
      const previousPhotos = [storedPhoto(Pose.FRONT, EARLIER_FEEDBACK_ID, { takenAt: TAKEN_BEFORE }), storedPhoto(Pose.BACK, EARLIER_FEEDBACK_ID, { takenAt: TAKEN_BEFORE })];
      getFeedback.mockResolvedValue(buildDetail({ previousPhotos }));

      const res = await call('GET', FEEDBACK_URL, studentToken);

      expect(res.json().previousPhotos).toHaveLength(previousPhotos.length);
      res.json().previousPhotos.forEach((photo, index) => expect(photo).toMatchObject(expectedPhoto(previousPhotos[index])));
    });

    it('should sign every photo URL for one hour', async () => {
      const photo = storedPhoto(Pose.LEFT);
      const previous = storedPhoto(Pose.LEFT, EARLIER_FEEDBACK_ID);
      getFeedback.mockResolvedValue(buildDetail({ photos: [photo], previousPhotos: [previous] }));

      await call('GET', FEEDBACK_URL, studentToken);

      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(photo.fileKey, PHOTO_READ_URL_EXPIRES_SECONDS);
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(previous.fileKey, PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('should label the poses in en-US when asked', async () => {
      const photos = [storedPhoto(Pose.RIGHT)];
      getFeedback.mockResolvedValue(buildDetail({ photos, previousPhotos: photos }));

      const res = await call('GET', FEEDBACK_URL, studentToken, { language: ENGLISH });

      const expectedLabel = enUS.categorical[POSE_NAMESPACE][Pose.RIGHT];
      expect(expectedLabel).toEqual(expect.any(String));
      expect(res.json().photos[0].poseLabel).toBe(expectedLabel);
      expect(res.json().previousPhotos[0].poseLabel).toBe(expectedLabel);
    });

    it('should keep every field the feedback had before', async () => {
      const questions = [{ id: QUESTION_ID, order: 1, text: 'Como está teu sono?', helpText: null, type: 'stars', required: true, minLabel: null, maxLabel: null }];
      const answers = [{ questionId: QUESTION_ID, score: 4, text: null }];
      getFeedback.mockResolvedValue(buildDetail({ questions, answers }));

      const res = await call('GET', FEEDBACK_URL, studentToken);

      expect(res.json()).toMatchObject({ ...buildHeader(), status: StudentFeedbackStatus.PENDING, answers });
      expect(res.json().questions[0]).toMatchObject(questions[0]);
    });
  });

  describe('POST /my/feedbacks/:id/submit', () => {
    it('should keep accepting a body with answers only', async () => {
      submitFeedback.mockResolvedValue({ nextFeedbackAt: null });
      const body = { answers: [{ questionId: QUESTION_ID, score: 4 }] };

      const res = await call('POST', SUBMIT_URL, studentToken, { payload: body });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(submitFeedback).toHaveBeenCalledExactlyOnceWith(prisma, USER_ID, FEEDBACK_ID, body, expect.any(Date));
      expect(res.json()).toEqual({ nextFeedbackAt: null });
    });
  });

  describe('GET /trainer/students/:studentId/feedbacks', () => {
    it('should expose the photos of each feedback with pose, pt-BR label, signed URL, source and takenAt', async () => {
      const photos = [storedPhoto(Pose.FRONT), storedPhoto(Pose.BACK, FEEDBACK_ID, { source: Source.GALLERY })];
      getStudentHistory.mockResolvedValue(buildHistory([buildHistoryFeedback({ photos })]));

      const res = await call('GET', HISTORY_URL, trainerToken);

      expect(res.statusCode).toBe(HTTP_OK);
      const sent = res.json().feedbacks[0].photos;
      expect(sent).toHaveLength(photos.length);
      sent.forEach((photo, index) => expect(photo).toMatchObject(expectedPhoto(photos[index])));
      expect(Object.keys(sent[0])).toEqual(expect.arrayContaining(PHOTO_CONTRACT_KEYS));
    });

    it('should sign the photo URLs of the history for one hour', async () => {
      const photo = storedPhoto(Pose.FRONT);
      getStudentHistory.mockResolvedValue(buildHistory([buildHistoryFeedback({ photos: [photo] })]));

      await call('GET', HISTORY_URL, trainerToken);

      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(photo.fileKey, PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('should expose an empty list for a feedback without photos', async () => {
      getStudentHistory.mockResolvedValue(buildHistory([buildHistoryFeedback()]));

      const res = await call('GET', HISTORY_URL, trainerToken);

      expect(res.json().feedbacks[0].photos).toEqual([]);
    });

    it('should keep the photos of each feedback apart', async () => {
      const earlier = buildHistoryFeedback({ id: EARLIER_FEEDBACK_ID, milestone: StudentFeedbackMilestone.D7, photos: [storedPhoto(Pose.FRONT, EARLIER_FEEDBACK_ID, { takenAt: TAKEN_BEFORE })] });
      const latest = buildHistoryFeedback({ photos: [storedPhoto(Pose.FRONT)] });
      getStudentHistory.mockResolvedValue(buildHistory([earlier, latest]));

      const res = await call('GET', HISTORY_URL, trainerToken);

      expect(res.json().feedbacks.map((feedback) => feedback.photos[0].url)).toEqual([
        signedUrl(keyOf(EARLIER_FEEDBACK_ID, Pose.FRONT), PHOTO_READ_URL_EXPIRES_SECONDS),
        signedUrl(keyOf(FEEDBACK_ID, Pose.FRONT), PHOTO_READ_URL_EXPIRES_SECONDS),
      ]);
    });

    it('should label the poses of the history in en-US when asked', async () => {
      getStudentHistory.mockResolvedValue(buildHistory([buildHistoryFeedback({ photos: [storedPhoto(Pose.BACK)] })]));

      const res = await call('GET', HISTORY_URL, trainerToken, { language: ENGLISH });

      const expectedLabel = enUS.categorical[POSE_NAMESPACE][Pose.BACK];
      expect(expectedLabel).toEqual(expect.any(String));
      expect(res.json().feedbacks[0].photos[0].poseLabel).toBe(expectedLabel);
    });

    it('should keep every field a feedback had before', async () => {
      const { photos: _photos, ...shipped } = buildHistoryFeedback();
      getStudentHistory.mockResolvedValue(buildHistory([buildHistoryFeedback({ photos: [storedPhoto(Pose.FRONT)] })]));

      const res = await call('GET', HISTORY_URL, trainerToken);

      expect(res.json().feedbacks[0]).toMatchObject(shipped);
    });

    it('should answer the 404 of the service, without any photo, for a student that is not linked to the trainer', async () => {
      getStudentHistory.mockRejectedValue(new NotFoundAppError({ message: 'Student not found', messageCode: 'student.notFound' }));

      const res = await call('GET', HISTORY_URL, trainerToken);

      expect(res.statusCode).toBe(HTTP_NOT_FOUND);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: 'student.notFound', message: expect.any(String) });
      expect(res.json()).not.toHaveProperty('feedbacks');
      expect(s3BucketHandler.resolveUrl).not.toHaveBeenCalled();
    });
  });

  describe('trainer config', () => {
    it.each([true, false])('GET should expose photosEnabled %s', async (photosEnabled) => {
      getConfig.mockResolvedValue({ ...CONFIG, photosEnabled });

      const res = await call('GET', CONFIG_URL, trainerToken);

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toEqual({ ...CONFIG, photosEnabled });
    });

    it('PUT should pass photosEnabled on to the service and return it', async () => {
      updateConfig.mockResolvedValue({ ...CONFIG, photosEnabled: true });

      const res = await call('PUT', CONFIG_URL, trainerToken, { payload: { photosEnabled: true } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(updateConfig).toHaveBeenCalledExactlyOnceWith(prisma, TRAINER_ID, { photosEnabled: true }, expect.any(Date));
      expect(res.json().photosEnabled).toBe(true);
    });

    it('PUT should keep accepting a body without photosEnabled', async () => {
      updateConfig.mockResolvedValue({ ...CONFIG, photosEnabled: false });

      const res = await call('PUT', CONFIG_URL, trainerToken, { payload: { d7: false } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(updateConfig).toHaveBeenCalledExactlyOnceWith(prisma, TRAINER_ID, { d7: false }, expect.any(Date));
    });

    it('PUT should reject a photosEnabled that is not a boolean with 400 validation.failed', async () => {
      const res = await call('PUT', CONFIG_URL, trainerToken, { payload: { photosEnabled: 'sometimes' } });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expect(updateConfig).not.toHaveBeenCalled();
    });
  });
});
