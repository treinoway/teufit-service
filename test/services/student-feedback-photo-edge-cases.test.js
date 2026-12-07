import { beforeEach, describe, expect, it } from 'vitest';
import { attachPhoto, createPhotoUploadUrl, removePhoto } from '../../src/services/student-feedback-photo-service.js';
import { getFeedback } from '../../src/services/student-feedback-student-service.js';
import { StudentFeedbackErrorCode, StudentFeedbackMessageCode, StudentFeedbackStatus } from '../../src/constants/student-feedback.js';
import {
  PHOTO_CONTENT_TYPE,
  PHOTO_KEY_PREFIX,
  PHOTO_MODEL,
  Pose,
  STUDENT_ID,
  Source,
  createPhotoWorld,
  createStorage,
  photoKey,
  photoOf,
  photosOf,
  seedAnsweredPhotoRequest,
  seedPhoto,
  seedPhotoRequest,
} from '../helpers/student-feedback-photo-world.js';
import { seedRequest } from '../helpers/student-feedback-world.js';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const HTTP_BAD_REQUEST = 400;
const HTTP_CONFLICT = 409;
const SENT_AT = new Date('2026-11-08T12:00:00Z');
const NOW = new Date('2026-11-08T18:00:00Z');
const AFTER_WINDOW = new Date(SENT_AT.getTime() + 3 * DAY_MS + HOUR_MS);
const EARLIER_SENT_AT = new Date(SENT_AT.getTime() - 30 * DAY_MS);
const LATER_SENT_AT = new Date(SENT_AT.getTime() + DAY_MS);
const SIZE_BYTES = 734003;
const SHARED_FILE = 'shared-upload';
const NEW_FILE = 'new-upload';

// Awaits the rejection and asserts the student-feedback error of the given key and HTTP status
async function expectFeedbackError(promise, key, httpStatus) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );
  expect(error).not.toBeNull();
  expect(StudentFeedbackErrorCode[key]).toEqual(expect.any(String));
  expect(error.httpStatus).toBe(httpStatus);
  expect(error.error).toBe(StudentFeedbackErrorCode[key]);
  expect(error.messageCode).toBe(StudentFeedbackMessageCode[key]);
}

// Storage key made of the request's own prefix followed by a raw file name (extension included)
function keyWithFileName(requestId, fileName) {
  return `${PHOTO_KEY_PREFIX}${STUDENT_ID}/${requestId}/${fileName}`;
}

describe('student feedback photos: edge cases', () => {
  let world;
  let storage;

  beforeEach(() => {
    world = createPhotoWorld();
    storage = createStorage();
    world.setClock(NOW);
  });

  function attach(requestId, pose, key, now = NOW) {
    return attachPhoto(world.prisma, storage, STUDENT_ID, requestId, { pose, key, source: Source.CAMERA }, now);
  }

  function photoOperations(requestId, now) {
    return [
      () => createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, requestId, { pose: Pose.FRONT, contentType: PHOTO_CONTENT_TYPE, sizeBytes: SIZE_BYTES }, now),
      () => attach(requestId, Pose.FRONT, photoKey(requestId, NEW_FILE), now),
      () => removePhoto(world.prisma, storage, STUDENT_ID, requestId, Pose.LEFT, now),
    ];
  }

  async function expectEveryOperationRefused(requestId, now, key) {
    for (const run of photoOperations(requestId, now)) await expectFeedbackError(run(), key, HTTP_CONFLICT);
    expect(storage.getSignedPutUrl).not.toHaveBeenCalled();
    expect(storage.deleteFile).not.toHaveBeenCalled();
  }

  describe('attachPhoto with a key another pose of the request already uses', () => {
    let request;
    let sharedKey;

    beforeEach(() => {
      request = seedPhotoRequest(world, { sentAt: SENT_AT });
      sharedKey = photoKey(request.id, SHARED_FILE);
      seedPhoto(world, request, Pose.LEFT, { fileKey: sharedKey });
    });

    it('refuses it with 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY', async () => {
      await expectFeedbackError(attach(request.id, Pose.FRONT, sharedKey), 'PHOTO_INVALID_KEY', HTTP_BAD_REQUEST);
    });

    it('stores nothing: the request keeps only the photo of the pose that owns the key', async () => {
      const before = structuredClone(world.rows(PHOTO_MODEL));

      await attach(request.id, Pose.FRONT, sharedKey).catch(() => null);

      expect(world.rows(PHOTO_MODEL)).toEqual(before);
      expect(photoOf(world, request.id, Pose.FRONT)).toBeUndefined();
    });

    it('deletes nothing from storage', async () => {
      await attach(request.id, Pose.FRONT, sharedKey).catch(() => null);

      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('keeps the photo the refused pose already had, and its object', async () => {
      const front = seedPhoto(world, request, Pose.FRONT);

      await expectFeedbackError(attach(request.id, Pose.FRONT, sharedKey), 'PHOTO_INVALID_KEY', HTTP_BAD_REQUEST);

      expect(photoOf(world, request.id, Pose.FRONT).fileKey).toBe(front.fileKey);
      expect(photoOf(world, request.id, Pose.LEFT).fileKey).toBe(sharedKey);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('still accepts the same key again for the pose that owns it', async () => {
      const photo = await attach(request.id, Pose.LEFT, sharedKey);

      expect(photo.fileKey).toBe(sharedKey);
      expect(photosOf(world, request.id)).toHaveLength(1);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });
  });

  describe('attachPhoto file-name rule under the prefix of the request', () => {
    let request;

    beforeEach(() => {
      request = seedPhotoRequest(world, { sentAt: SENT_AT });
    });

    it.each([
      ['another image extension', 'photo.png'],
      ['the long JPEG extension', 'photo.jpeg'],
      ['an upper-case extension', 'photo.JPG'],
      ['no extension', 'photo'],
      ['only the extension', '.jpg'],
      ['a space in the name', 'my photo.jpg'],
      ['a dot in the name', 'photo.v2.jpg'],
      ['a double extension', 'photo.jpg.jpg'],
      ['a trailing character after the extension', 'photo.jpg '],
      ['a query string', 'photo.jpg?x=1'],
      ['an accented letter', 'fóto.jpg'],
    ])('refuses %s with 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY and stores nothing', async (_scenario, fileName) => {
      await expectFeedbackError(attach(request.id, Pose.FRONT, keyWithFileName(request.id, fileName)), 'PHOTO_INVALID_KEY', HTTP_BAD_REQUEST);

      expect(photosOf(world, request.id)).toEqual([]);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it.each([
      ['letters and digits', 'Photo123.jpg'],
      ['an underscore', 'front_pose.jpg'],
      ['a hyphen', 'front-pose.jpg'],
      ['a UUID', '3f2b8c1e-9d4a-4c6b-8e2f-1a7b5c9d0e3f.jpg'],
    ])('accepts a name with %s', async (_scenario, fileName) => {
      const key = keyWithFileName(request.id, fileName);

      const photo = await attach(request.id, Pose.FRONT, key);

      expect(photo.fileKey).toBe(key);
      expect(photoOf(world, request.id, Pose.FRONT).fileKey).toBe(key);
    });
  });

  describe('closed request that never asked for photos', () => {
    it('answers 409 STUDENT_FEEDBACK_ALREADY_SUBMITTED, not PHOTOS_NOT_REQUESTED, once answered', async () => {
      const request = seedRequest(world, { sentAt: SENT_AT, status: StudentFeedbackStatus.ANSWERED, submittedAt: NOW });

      await expectEveryOperationRefused(request.id, NOW, 'ALREADY_SUBMITTED');
    });

    it('answers 409 STUDENT_FEEDBACK_EXPIRED, not PHOTOS_NOT_REQUESTED, past the answer window', async () => {
      const request = seedRequest(world, { sentAt: SENT_AT });

      await expectEveryOperationRefused(request.id, AFTER_WINDOW, 'EXPIRED');
    });

    it('answers 409 STUDENT_FEEDBACK_EXPIRED, not PHOTOS_NOT_REQUESTED, when marked expired', async () => {
      const request = seedRequest(world, { sentAt: SENT_AT, status: StudentFeedbackStatus.EXPIRED });

      await expectEveryOperationRefused(request.id, AFTER_WINDOW, 'EXPIRED');
    });

    it('answers 409 STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED while it is still open', async () => {
      const request = seedRequest(world, { sentAt: SENT_AT });

      await expectEveryOperationRefused(request.id, NOW, 'PHOTOS_NOT_REQUESTED');
    });
  });

  describe('getFeedback previousPhotos', () => {
    it('ignores an answered request sent later than the one being read', async () => {
      const request = seedPhotoRequest(world, { sentAt: SENT_AT });
      const earlier = seedAnsweredPhotoRequest(world, { sentAt: EARLIER_SENT_AT });
      const later = seedAnsweredPhotoRequest(world, { sentAt: LATER_SENT_AT });
      const earlierLeft = seedPhoto(world, earlier, Pose.LEFT);
      seedPhoto(world, later, Pose.LEFT);
      seedPhoto(world, later, Pose.FRONT);

      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.previousPhotos.map((photo) => [photo.pose, photo.fileKey])).toEqual([[Pose.LEFT, earlierLeft.fileKey]]);
    });

    it('is empty when the only answered request with photos was sent later', async () => {
      const request = seedPhotoRequest(world, { sentAt: SENT_AT });
      const later = seedAnsweredPhotoRequest(world, { sentAt: LATER_SENT_AT });
      seedPhoto(world, later, Pose.LEFT);

      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.previousPhotos).toEqual([]);
    });

    it('never offers the photos of the request itself as previous once it is answered', async () => {
      const request = seedAnsweredPhotoRequest(world, { sentAt: SENT_AT });
      seedPhoto(world, request, Pose.LEFT);

      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.previousPhotos).toEqual([]);
      expect(feedback.photos.map((photo) => photo.pose)).toEqual([Pose.LEFT]);
    });
  });

  describe('getFeedback of a request that did not ask for photos', () => {
    let request;

    beforeEach(() => {
      request = seedRequest(world, { sentAt: SENT_AT });
      const earlier = seedAnsweredPhotoRequest(world, { sentAt: EARLIER_SENT_AT });
      seedPhoto(world, earlier, Pose.LEFT);
      seedPhoto(world, earlier, Pose.FRONT);
    });

    it('reports requestsPhotos false', async () => {
      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.requestsPhotos).toBe(false);
    });

    it('returns previousPhotos empty even when earlier answered requests have photos', async () => {
      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.previousPhotos).toEqual([]);
    });

    it('returns photos empty even when a photo row exists for the request', async () => {
      seedPhoto(world, request, Pose.LEFT);

      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback.photos).toEqual([]);
    });

    it('returns both lists empty for a request created before the photos existed', async () => {
      delete request.requestsPhotos;

      const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

      expect(feedback).toMatchObject({ requestsPhotos: false, photos: [], previousPhotos: [] });
    });
  });
});
