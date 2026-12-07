import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// Stand-ins of the photo service, created before the mocks are hoisted
const photoService = vi.hoisted(() => ({
  createPhotoUploadUrl: vi.fn(),
  attachPhoto: vi.fn(),
  removePhoto: vi.fn(),
}));

vi.mock('../../src/db.js', () => ({
  prisma: { $disconnect: vi.fn(), trainer: { findUnique: vi.fn() } },
}));

vi.mock('../../src/services/student-feedback-photo-service.js', () => photoService);

import { buildServer } from '../../api/server.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { prisma } from '../../src/db.js';
import { AppError } from '../../src/errors/app-error.js';
import { StudentFeedbackErrorCode, StudentFeedbackMessageCode } from '../../src/constants/student-feedback.js';
import enUS from '../../src/i18n/locales/en-US.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import {
  PHOTO_CONTENT_TYPE,
  PHOTO_MAX_SIZE_BYTES,
  PHOTO_READ_URL_EXPIRES_SECONDS,
  PHOTO_UPLOAD_METHOD,
  POSES_IN_CAPTURE_ORDER,
  Pose,
  SIGNED_PUT_URL,
  Source,
} from '../helpers/student-feedback-photo-world.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const FEEDBACK_ID = '44444444-4444-4444-8444-444444444444';
const NOT_A_UUID = 'not-a-uuid';
const UNKNOWN_POSE = 'profile';
const PHOTO_KEY = `feedback-photos/${USER_ID}/${FEEDBACK_ID}/99999999-9999-4999-8999-999999999999.jpg`;
const TAKEN_AT = '2026-11-08T18:00:00.000Z';
const UPLOAD_EXPIRES_AT = '2026-11-08T18:15:00.000Z';
const SIZE_BYTES = 734003;
const POSE_NAMESPACE = 'studentFeedbackPhotoPose';
const LANGUAGE_HEADER = 'app-language';
const ENGLISH = 'en-US';

// Booting the whole server cold (imports of every route and plugin) can take far longer than the 10 s default hook timeout on a loaded machine
const SERVER_LIFECYCLE_TIMEOUT_MS = 120000;

const HTTP_OK = 200;
const HTTP_NO_CONTENT = 204;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';

const PHOTOS_URL = `/my/feedbacks/${FEEDBACK_ID}/photos`;
const UPLOAD_URL = `${PHOTOS_URL}/upload-url`;
const UPLOAD_BODY = Object.freeze({ pose: Pose.FRONT, contentType: PHOTO_CONTENT_TYPE, sizeBytes: SIZE_BYTES });
const ATTACH_BODY = Object.freeze({ key: PHOTO_KEY, source: Source.CAMERA });
const UPLOAD_DESCRIPTOR = Object.freeze({
  key: PHOTO_KEY,
  uploadUrl: SIGNED_PUT_URL,
  method: PHOTO_UPLOAD_METHOD,
  headers: { 'Content-Type': PHOTO_CONTENT_TYPE },
  expiresAt: UPLOAD_EXPIRES_AT,
});
const PHOTO_ROUTES = [
  ['POST', UPLOAD_URL, UPLOAD_BODY],
  ['PUT', poseUrl(Pose.FRONT), ATTACH_BODY],
  ['DELETE', poseUrl(Pose.FRONT), undefined],
];
// Service refusals every photo endpoint must pass on, by key of StudentFeedbackErrorCode
const REFUSALS = [
  ['NOT_FOUND', HTTP_NOT_FOUND],
  ['ALREADY_SUBMITTED', HTTP_CONFLICT],
  ['EXPIRED', HTTP_CONFLICT],
  ['PHOTOS_NOT_REQUESTED', HTTP_CONFLICT],
];

let app = null;
let studentToken = null;

// URL of the photo of a pose of the feedback
function poseUrl(pose, feedbackId = FEEDBACK_ID) {
  return `/my/feedbacks/${feedbackId}/photos/${pose}`;
}

// Sends the request as the student unless told otherwise
function call(method, url, { payload, anonymous = false, headers = {} } = {}) {
  const auth = anonymous ? {} : { authorization: `Bearer ${studentToken}` };
  return app.inject({ method, url, headers: { ...auth, ...headers }, payload });
}

// Error of the student feedback contract for the given key of StudentFeedbackErrorCode
function feedbackError(key, httpStatus) {
  return new AppError({ httpStatus, error: StudentFeedbackErrorCode[key], messageCode: StudentFeedbackMessageCode[key], message: 'Refused', details: {} });
}

// The photo as the service returns it after an attach
function buildAttachedPhoto(pose = Pose.FRONT, source = Source.CAMERA) {
  return { pose, fileKey: PHOTO_KEY, source, takenAt: TAKEN_AT };
}

// Signed URL the storage stand-in gives for a key and an expiry
function signedUrl(key, expiresIn) {
  return `https://bucket.example/${key}?expires=${expiresIn}`;
}

// Asserts that no photo service ran
function expectNoServiceCalled() {
  for (const service of Object.values(photoService)) expect(service).not.toHaveBeenCalled();
}

beforeAll(async () => {
  app = await buildServer({ logger: false, adminDb: { $disconnect: vi.fn() } });
  await app.ready();
  studentToken = app.jwt.sign({ sub: USER_ID, email: 'student@example.com', roles: [] });
}, SERVER_LIFECYCLE_TIMEOUT_MS);

afterAll(async () => {
  await app?.close().catch(() => {});
}, SERVER_LIFECYCLE_TIMEOUT_MS);

beforeEach(() => {
  vi.spyOn(s3BucketHandler, 'resolveUrl').mockImplementation(async (key, expiresIn) => (key ? signedUrl(key, expiresIn) : null));
  photoService.createPhotoUploadUrl.mockResolvedValue({ ...UPLOAD_DESCRIPTOR });
  photoService.attachPhoto.mockResolvedValue(buildAttachedPhoto());
  photoService.removePhoto.mockResolvedValue(undefined);
});

describe('student feedback photo routes', () => {
  describe('authentication', () => {
    it.each(PHOTO_ROUTES)('should reject %s %s without a token with 401 in the unified contract', async (method, url, payload) => {
      const res = await call(method, url, { payload, anonymous: true });

      expect(res.statusCode).toBe(HTTP_UNAUTHORIZED);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) });
      expectNoServiceCalled();
    });

    it.each(PHOTO_ROUTES)('should let a user without any role reach %s %s', async (method, url, payload) => {
      const res = await call(method, url, { payload });

      expect([HTTP_OK, HTTP_NO_CONTENT]).toContain(res.statusCode);
      expect(prisma.trainer.findUnique).not.toHaveBeenCalled();
    });
  });

  describe('POST /my/feedbacks/:id/photos/upload-url', () => {
    it('should ask the service for an upload URL of the authenticated student, with the storage handler', async () => {
      const res = await call('POST', UPLOAD_URL, { payload: UPLOAD_BODY });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(photoService.createPhotoUploadUrl).toHaveBeenCalledExactlyOnceWith(prisma, s3BucketHandler, USER_ID, FEEDBACK_ID, { ...UPLOAD_BODY }, expect.any(Date));
    });

    it('should return the upload descriptor: key, uploadUrl, method, headers and expiresAt', async () => {
      const res = await call('POST', UPLOAD_URL, { payload: UPLOAD_BODY });

      expect(res.json()).toEqual(UPLOAD_DESCRIPTOR);
    });

    it.each(POSES_IN_CAPTURE_ORDER)('should accept the pose %s', async (pose) => {
      const res = await call('POST', UPLOAD_URL, { payload: { ...UPLOAD_BODY, pose } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(photoService.createPhotoUploadUrl.mock.calls[0][4].pose).toBe(pose);
    });

    it('should accept a photo of exactly 5 MB', async () => {
      const res = await call('POST', UPLOAD_URL, { payload: { ...UPLOAD_BODY, sizeBytes: PHOTO_MAX_SIZE_BYTES } });

      expect(res.statusCode).toBe(HTTP_OK);
    });

    it('should strip an unknown property of the body before calling the service', async () => {
      const res = await call('POST', UPLOAD_URL, { payload: { ...UPLOAD_BODY, key: 'feedback-photos/someone-else/x.jpg' } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(photoService.createPhotoUploadUrl.mock.calls[0][4]).toEqual(UPLOAD_BODY);
    });

    it.each([
      ['a PNG', { ...UPLOAD_BODY, contentType: 'image/png' }],
      ['a HEIC', { ...UPLOAD_BODY, contentType: 'image/heic' }],
      ['a video', { ...UPLOAD_BODY, contentType: 'video/mp4' }],
      ['the non-standard image/jpg type', { ...UPLOAD_BODY, contentType: 'image/jpg' }],
      ['one byte over 5 MB', { ...UPLOAD_BODY, sizeBytes: PHOTO_MAX_SIZE_BYTES + 1 }],
      ['an empty file', { ...UPLOAD_BODY, sizeBytes: 0 }],
      ['a negative size', { ...UPLOAD_BODY, sizeBytes: -1 }],
      ['a fractional size', { ...UPLOAD_BODY, sizeBytes: 10.5 }],
      ['an unknown pose', { ...UPLOAD_BODY, pose: UNKNOWN_POSE }],
      ['a pose in upper case', { ...UPLOAD_BODY, pose: 'FRONT' }],
      ['a body without pose', { contentType: PHOTO_CONTENT_TYPE, sizeBytes: SIZE_BYTES }],
      ['a body without contentType', { pose: Pose.FRONT, sizeBytes: SIZE_BYTES }],
      ['a body without sizeBytes', { pose: Pose.FRONT, contentType: PHOTO_CONTENT_TYPE }],
      ['an empty body', {}],
    ])('should reject %s with 400 validation.failed', async (_scenario, payload) => {
      const res = await call('POST', UPLOAD_URL, { payload });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE, message: expect.any(String) });
      expect(Array.isArray(res.json().details)).toBe(true);
      expectNoServiceCalled();
    });

    it('should reject a feedback id that is not a uuid with 400 validation.failed', async () => {
      const res = await call('POST', `/my/feedbacks/${NOT_A_UUID}/photos/upload-url`, { payload: UPLOAD_BODY });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
      expectNoServiceCalled();
    });
  });

  describe('PUT /my/feedbacks/:id/photos/:pose', () => {
    it('should attach the key to the pose of the path for the authenticated student, with the storage handler', async () => {
      const res = await call('PUT', poseUrl(Pose.BACK), { payload: ATTACH_BODY });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(photoService.attachPhoto).toHaveBeenCalledExactlyOnceWith(prisma, s3BucketHandler, USER_ID, FEEDBACK_ID, { pose: Pose.BACK, ...ATTACH_BODY }, expect.any(Date));
    });

    it('should return the photo with pose, pt-BR label, signed URL, source and takenAt', async () => {
      const res = await call('PUT', poseUrl(Pose.FRONT), { payload: ATTACH_BODY });

      expect(res.json()).toMatchObject({
        pose: Pose.FRONT,
        poseLabel: ptBR.categorical[POSE_NAMESPACE][Pose.FRONT],
        url: signedUrl(PHOTO_KEY, PHOTO_READ_URL_EXPIRES_SECONDS),
        source: Source.CAMERA,
        takenAt: TAKEN_AT,
      });
    });

    it('should label the pose in en-US when asked', async () => {
      const res = await call('PUT', poseUrl(Pose.FRONT), { payload: ATTACH_BODY, headers: { [LANGUAGE_HEADER]: ENGLISH } });

      expect(res.json().poseLabel).toBe(enUS.categorical[POSE_NAMESPACE][Pose.FRONT]);
    });

    it('should sign the URL of the photo for one hour', async () => {
      await call('PUT', poseUrl(Pose.FRONT), { payload: ATTACH_BODY });

      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(PHOTO_KEY, PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('should accept a photo picked from the gallery', async () => {
      photoService.attachPhoto.mockResolvedValue(buildAttachedPhoto(Pose.FREE, Source.GALLERY));

      const res = await call('PUT', poseUrl(Pose.FREE), { payload: { key: PHOTO_KEY, source: Source.GALLERY } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(res.json()).toMatchObject({ pose: Pose.FREE, source: Source.GALLERY });
      expect(photoService.attachPhoto.mock.calls[0][4]).toEqual({ pose: Pose.FREE, key: PHOTO_KEY, source: Source.GALLERY });
    });

    it('should take the pose from the path, never from the body', async () => {
      const res = await call('PUT', poseUrl(Pose.LEFT), { payload: { ...ATTACH_BODY, pose: Pose.RIGHT } });

      expect(res.statusCode).toBe(HTTP_OK);
      expect(photoService.attachPhoto.mock.calls[0][4]).toEqual({ pose: Pose.LEFT, ...ATTACH_BODY });
    });

    it.each([
      ['an unknown source', poseUrl(Pose.FRONT), { key: PHOTO_KEY, source: 'screenshot' }],
      ['a body without source', poseUrl(Pose.FRONT), { key: PHOTO_KEY }],
      ['a body without key', poseUrl(Pose.FRONT), { source: Source.CAMERA }],
      ['a key that is not a string', poseUrl(Pose.FRONT), { key: { path: PHOTO_KEY }, source: Source.CAMERA }],
      ['an empty body', poseUrl(Pose.FRONT), {}],
      ['an unknown pose in the path', poseUrl(UNKNOWN_POSE), ATTACH_BODY],
      ['a feedback id that is not a uuid', poseUrl(Pose.FRONT, NOT_A_UUID), ATTACH_BODY],
    ])('should reject %s with 400 validation.failed', async (_scenario, url, payload) => {
      const res = await call('PUT', url, { payload });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE, message: expect.any(String) });
      expect(Array.isArray(res.json().details)).toBe(true);
      expectNoServiceCalled();
    });

    it('should answer 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY in the unified contract when the service refuses the key', async () => {
      photoService.attachPhoto.mockRejectedValue(feedbackError('PHOTO_INVALID_KEY', HTTP_BAD_REQUEST));

      const res = await call('PUT', poseUrl(Pose.FRONT), { payload: ATTACH_BODY });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toEqual({
        error: 'STUDENT_FEEDBACK_PHOTO_INVALID_KEY',
        messageCode: 'studentFeedback.photoInvalidKey',
        message: ptBR.errors['studentFeedback.photoInvalidKey'],
        details: {},
      });
    });
  });

  describe('DELETE /my/feedbacks/:id/photos/:pose', () => {
    it('should remove the photo of the pose for the authenticated student, with the storage handler', async () => {
      await call('DELETE', poseUrl(Pose.RIGHT));

      expect(photoService.removePhoto).toHaveBeenCalledExactlyOnceWith(prisma, s3BucketHandler, USER_ID, FEEDBACK_ID, Pose.RIGHT, expect.any(Date));
    });

    it('should answer 204 without a body', async () => {
      const res = await call('DELETE', poseUrl(Pose.RIGHT));

      expect(res.statusCode).toBe(HTTP_NO_CONTENT);
      expect(res.body).toBe('');
    });

    it.each([
      ['an unknown pose', poseUrl(UNKNOWN_POSE)],
      ['a feedback id that is not a uuid', poseUrl(Pose.FRONT, NOT_A_UUID)],
    ])('should reject %s with 400 validation.failed', async (_scenario, url) => {
      const res = await call('DELETE', url);

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
      expectNoServiceCalled();
    });

    it('should answer 404 STUDENT_FEEDBACK_PHOTO_NOT_FOUND in the unified contract for a pose without a photo', async () => {
      photoService.removePhoto.mockRejectedValue(feedbackError('PHOTO_NOT_FOUND', HTTP_NOT_FOUND));

      const res = await call('DELETE', poseUrl(Pose.RIGHT));

      expect(res.statusCode).toBe(HTTP_NOT_FOUND);
      expect(res.json()).toEqual({
        error: 'STUDENT_FEEDBACK_PHOTO_NOT_FOUND',
        messageCode: 'studentFeedback.photoNotFound',
        message: ptBR.errors['studentFeedback.photoNotFound'],
        details: {},
      });
    });
  });

  describe('refusals of the service', () => {
    const cases = REFUSALS.flatMap(([key, status]) => PHOTO_ROUTES.map(([method, url, payload]) => [method, url, status, key, payload]));

    it.each(cases)('should answer %s %s with %i %s in the unified contract', async (method, url, status, key, payload) => {
      for (const service of Object.values(photoService)) service.mockRejectedValue(feedbackError(key, status));

      const res = await call(method, url, { payload });

      expect(StudentFeedbackErrorCode[key]).toEqual(expect.any(String));
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({
        error: StudentFeedbackErrorCode[key],
        messageCode: StudentFeedbackMessageCode[key],
        message: ptBR.errors[StudentFeedbackMessageCode[key]],
        details: {},
      });
    });

    it('should translate the photos-not-requested message to en-US when asked', async () => {
      photoService.attachPhoto.mockRejectedValue(feedbackError('PHOTOS_NOT_REQUESTED', HTTP_CONFLICT));

      const res = await call('PUT', poseUrl(Pose.FRONT), { payload: ATTACH_BODY, headers: { [LANGUAGE_HEADER]: ENGLISH } });

      expect(res.statusCode).toBe(HTTP_CONFLICT);
      expect(res.json()).toMatchObject({ messageCode: 'studentFeedback.photosNotRequested', message: enUS.errors['studentFeedback.photosNotRequested'] });
    });
  });
});
