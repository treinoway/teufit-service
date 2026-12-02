import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachPhoto, createPhotoUploadUrl, removePhoto } from '../../src/services/student-feedback-photo-service.js';
import { StudentFeedbackErrorCode, StudentFeedbackMessageCode, StudentFeedbackStatus } from '../../src/constants/student-feedback.js';
import {
  OTHER_STUDENT_ID,
  PHOTO_CONTENT_TYPE,
  PHOTO_KEY_PREFIX,
  PHOTO_MAX_SIZE_BYTES,
  PHOTO_UPLOAD_METHOD,
  PHOTO_UPLOAD_URL_EXPIRES_SECONDS,
  POSES_IN_CAPTURE_ORDER,
  Pose,
  SIGNED_PUT_URL,
  STUDENT_ID,
  Source,
  createPhotoWorld,
  createStorage,
  deletedKeys,
  photoKey,
  photoOf,
  photosOf,
  seedPhoto,
  seedPhotoRequest,
} from '../helpers/student-feedback-photo-world.js';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const SENT_AT = new Date('2026-11-08T12:00:00Z');
const NOW = new Date('2026-11-08T18:00:00Z');
const LATER = new Date('2026-11-09T09:30:00Z');
const AFTER_WINDOW = new Date(SENT_AT.getTime() + 3 * DAY_MS + HOUR_MS);
const UNKNOWN_ID = 'request-unknown';
const SIZE_BYTES = 734003;
const FIRST_FILE = 'first-upload';
const SECOND_FILE = 'second-upload';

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

// Schema-valid body of an upload URL request for a pose
function uploadBody(pose = Pose.FRONT, sizeBytes = SIZE_BYTES) {
  return { pose, contentType: PHOTO_CONTENT_TYPE, sizeBytes };
}

describe('student feedback photo service', () => {
  let world;
  let storage;
  let request;

  beforeEach(() => {
    world = createPhotoWorld();
    storage = createStorage();
    world.setClock(NOW);
    request = seedPhotoRequest(world, { sentAt: SENT_AT });
  });

  function photoOperations(requestId, studentId, now) {
    return [
      ['createPhotoUploadUrl', () => createPhotoUploadUrl(world.prisma, storage, studentId, requestId, uploadBody(), now)],
      ['attachPhoto', () => attachPhoto(world.prisma, storage, studentId, requestId, { pose: Pose.FRONT, key: photoKey(requestId, FIRST_FILE, studentId), source: Source.CAMERA }, now)],
      ['removePhoto', () => removePhoto(world.prisma, storage, studentId, requestId, Pose.LEFT, now)],
    ];
  }

  async function expectEveryOperationRefused({ requestId = request.id, studentId = STUDENT_ID, now = NOW }, key, httpStatus) {
    const before = structuredClone(world.rows('studentFeedbackPhoto'));
    for (const [, run] of photoOperations(requestId, studentId, now)) await expectFeedbackError(run(), key, httpStatus);
    expect(world.rows('studentFeedbackPhoto')).toEqual(before);
    expect(storage.getSignedPutUrl).not.toHaveBeenCalled();
    expect(storage.deleteFile).not.toHaveBeenCalled();
  }

  describe('createPhotoUploadUrl', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(NOW);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it.each(POSES_IN_CAPTURE_ORDER)('builds a key under the prefix of the student and the request for the pose %s', async (pose) => {
      const result = await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(pose), NOW);

      expect(result.key).toMatch(new RegExp(`^${PHOTO_KEY_PREFIX}${STUDENT_ID}/${request.id}/[0-9a-f-]{36}\\.jpg$`));
    });

    it('generates a distinct key on each call', async () => {
      const first = await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW);
      const second = await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW);

      expect(first.key).not.toBe(second.key);
    });

    it('signs the PUT with the key, the JPEG content type, the exact size and the upload expiry', async () => {
      const result = await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW);

      expect(storage.getSignedPutUrl).toHaveBeenCalledExactlyOnceWith({
        key: result.key,
        contentType: PHOTO_CONTENT_TYPE,
        contentLength: SIZE_BYTES,
        expiresIn: PHOTO_UPLOAD_URL_EXPIRES_SECONDS,
      });
    });

    it('signs a photo of exactly the maximum size', async () => {
      await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(Pose.BACK, PHOTO_MAX_SIZE_BYTES), NOW);

      expect(storage.getSignedPutUrl).toHaveBeenCalledWith(expect.objectContaining({ contentLength: PHOTO_MAX_SIZE_BYTES }));
    });

    it('returns the upload descriptor with the signed URL, the method, the headers and the expiry instant', async () => {
      const result = await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW);

      expect(result).toEqual({
        key: expect.any(String),
        uploadUrl: SIGNED_PUT_URL,
        method: PHOTO_UPLOAD_METHOD,
        headers: { 'Content-Type': PHOTO_CONTENT_TYPE },
        expiresAt: new Date(NOW.getTime() + PHOTO_UPLOAD_URL_EXPIRES_SECONDS * 1000).toISOString(),
      });
    });

    it('stores no photo: the upload is only attached by a later call', async () => {
      await createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW);

      expect(photosOf(world, request.id)).toEqual([]);
    });

    it('propagates a storage failure', async () => {
      storage.getSignedPutUrl.mockRejectedValue(new TypeError('storage down'));

      await expect(createPhotoUploadUrl(world.prisma, storage, STUDENT_ID, request.id, uploadBody(), NOW)).rejects.toThrow('storage down');
    });
  });

  describe('attachPhoto', () => {
    it('stores the photo of the pose with its key and source', async () => {
      const key = photoKey(request.id, FIRST_FILE);

      await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key, source: Source.CAMERA }, NOW);

      expect(photosOf(world, request.id)).toHaveLength(1);
      expect(photoOf(world, request.id, Pose.FRONT)).toMatchObject({ requestId: request.id, pose: Pose.FRONT, fileKey: key, source: Source.CAMERA });
    });

    it('returns the photo with its pose, key, source and the instant it was attached', async () => {
      const key = photoKey(request.id, FIRST_FILE);

      const photo = await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key, source: Source.CAMERA }, NOW);

      expect(photo).toEqual({ pose: Pose.FRONT, fileKey: key, source: Source.CAMERA, takenAt: NOW });
    });

    it('stores a photo picked from the gallery with the gallery source', async () => {
      const key = photoKey(request.id, FIRST_FILE);

      const photo = await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FREE, key, source: Source.GALLERY }, NOW);

      expect(photo.source).toBe(Source.GALLERY);
      expect(photoOf(world, request.id, Pose.FREE).source).toBe(Source.GALLERY);
    });

    it('deletes nothing from storage on the first photo of a pose', async () => {
      await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: photoKey(request.id, FIRST_FILE), source: Source.CAMERA }, NOW);

      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    it('keeps the photos of the other poses', async () => {
      const left = seedPhoto(world, request, Pose.LEFT);

      await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: photoKey(request.id, FIRST_FILE), source: Source.CAMERA }, NOW);

      expect(photosOf(world, request.id).map((row) => row.pose).sort()).toEqual([Pose.FRONT, Pose.LEFT].sort());
      expect(photoOf(world, request.id, Pose.LEFT).fileKey).toBe(left.fileKey);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });

    describe('when the pose already has a photo', () => {
      let firstKey;
      let secondKey;

      beforeEach(async () => {
        firstKey = photoKey(request.id, FIRST_FILE);
        secondKey = photoKey(request.id, SECOND_FILE);
        await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: firstKey, source: Source.CAMERA }, NOW);
        world.setClock(LATER);
      });

      it('replaces it: the pose keeps a single photo with the new key and source', async () => {
        await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: secondKey, source: Source.GALLERY }, LATER);

        expect(photosOf(world, request.id)).toHaveLength(1);
        expect(photoOf(world, request.id, Pose.FRONT)).toMatchObject({ fileKey: secondKey, source: Source.GALLERY });
      });

      it('returns the new photo taken at the instant of the replacement', async () => {
        const photo = await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: secondKey, source: Source.GALLERY }, LATER);

        expect(photo).toEqual({ pose: Pose.FRONT, fileKey: secondKey, source: Source.GALLERY, takenAt: LATER });
      });

      it('deletes the previous object from storage, and only that one', async () => {
        await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: secondKey, source: Source.CAMERA }, LATER);

        expect(deletedKeys(storage)).toEqual([firstKey]);
      });

      it('still replaces the photo when the previous object cannot be deleted', async () => {
        storage.deleteFile.mockRejectedValue(new TypeError('storage down'));

        const photo = await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: secondKey, source: Source.CAMERA }, LATER);

        expect(photo.fileKey).toBe(secondKey);
        expect(photoOf(world, request.id, Pose.FRONT).fileKey).toBe(secondKey);
      });

      it('never deletes the object when the same key is attached again', async () => {
        await attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: firstKey, source: Source.CAMERA }, LATER);

        expect(storage.deleteFile).not.toHaveBeenCalled();
        expect(photoOf(world, request.id, Pose.FRONT).fileKey).toBe(firstKey);
      });
    });

    describe('key outside the prefix of the request', () => {
      function foreignKeys() {
        const otherRequest = seedPhotoRequest(world, { sentAt: new Date(SENT_AT.getTime() - 30 * DAY_MS), status: StudentFeedbackStatus.EXPIRED });
        const ownPrefix = `${PHOTO_KEY_PREFIX}${STUDENT_ID}/${request.id}/`;
        return [
          ['the prefix of another student', photoKey(request.id, FIRST_FILE, OTHER_STUDENT_ID)],
          ['the prefix of another request of the student', photoKey(otherRequest.id, FIRST_FILE)],
          ['another storage prefix', `exercise-videos/${STUDENT_ID}/${request.id}/${FIRST_FILE}.jpg`],
          ['an avatar key', `avatars/${FIRST_FILE}.jpg`],
          ['a traversal out of the prefix', `${ownPrefix}../${otherRequest.id}/${FIRST_FILE}.jpg`],
          ['a nested path under the prefix', `${ownPrefix}nested/${FIRST_FILE}.jpg`],
          ['the bare prefix without a file name', ownPrefix],
          ['a prefix lookalike without the slash', `${PHOTO_KEY_PREFIX}${STUDENT_ID}/${request.id}${FIRST_FILE}.jpg`],
          ['a full URL', `https://bucket.example/${ownPrefix}${FIRST_FILE}.jpg`],
          ['an empty string', ''],
        ];
      }

      it('refuses each of them with 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY and stores nothing', async () => {
        for (const [scenario, key] of foreignKeys()) {
          const attempt = attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key, source: Source.CAMERA }, NOW);

          await expectFeedbackError(attempt, 'PHOTO_INVALID_KEY', HTTP_BAD_REQUEST);
          expect(photosOf(world, request.id), scenario).toEqual([]);
        }
      });

      it('keeps the photo the pose already had and its object', async () => {
        const existing = seedPhoto(world, request, Pose.FRONT);

        const attempt = attachPhoto(world.prisma, storage, STUDENT_ID, request.id, { pose: Pose.FRONT, key: photoKey(request.id, FIRST_FILE, OTHER_STUDENT_ID), source: Source.CAMERA }, NOW);

        await expectFeedbackError(attempt, 'PHOTO_INVALID_KEY', HTTP_BAD_REQUEST);
        expect(photoOf(world, request.id, Pose.FRONT).fileKey).toBe(existing.fileKey);
        expect(storage.deleteFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('removePhoto', () => {
    it('deletes the photo row of the pose', async () => {
      seedPhoto(world, request, Pose.LEFT);

      await removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.LEFT, NOW);

      expect(photosOf(world, request.id)).toEqual([]);
    });

    it('deletes the object of the photo from storage', async () => {
      const photo = seedPhoto(world, request, Pose.LEFT);

      await removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.LEFT, NOW);

      expect(deletedKeys(storage)).toEqual([photo.fileKey]);
    });

    it('keeps the photos and objects of the other poses', async () => {
      seedPhoto(world, request, Pose.LEFT);
      const right = seedPhoto(world, request, Pose.RIGHT);

      await removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.LEFT, NOW);

      expect(photosOf(world, request.id).map((row) => row.fileKey)).toEqual([right.fileKey]);
      expect(deletedKeys(storage)).not.toContain(right.fileKey);
    });

    it('keeps the photo of the same pose of another request', async () => {
      const otherRequest = seedPhotoRequest(world, { sentAt: new Date(SENT_AT.getTime() - 30 * DAY_MS), status: StudentFeedbackStatus.ANSWERED });
      const otherPhoto = seedPhoto(world, otherRequest, Pose.LEFT);
      seedPhoto(world, request, Pose.LEFT);

      await removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.LEFT, NOW);

      expect(photosOf(world, otherRequest.id)).toHaveLength(1);
      expect(deletedKeys(storage)).not.toContain(otherPhoto.fileKey);
    });

    it('still removes the photo when the object cannot be deleted', async () => {
      seedPhoto(world, request, Pose.LEFT);
      storage.deleteFile.mockRejectedValue(new TypeError('storage down'));

      await expect(removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.LEFT, NOW)).resolves.not.toThrow();
      expect(photosOf(world, request.id)).toEqual([]);
    });

    it('refuses a pose without a photo with 404 STUDENT_FEEDBACK_PHOTO_NOT_FOUND', async () => {
      seedPhoto(world, request, Pose.LEFT);

      await expectFeedbackError(removePhoto(world.prisma, storage, STUDENT_ID, request.id, Pose.RIGHT, NOW), 'PHOTO_NOT_FOUND', HTTP_NOT_FOUND);
      expect(photosOf(world, request.id)).toHaveLength(1);
      expect(storage.deleteFile).not.toHaveBeenCalled();
    });
  });

  describe('requests that do not accept photos', () => {
    beforeEach(() => {
      seedPhoto(world, request, Pose.LEFT);
    });

    it('refuses every operation on a request that does not exist with 404 STUDENT_FEEDBACK_NOT_FOUND', async () => {
      await expectEveryOperationRefused({ requestId: UNKNOWN_ID }, 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('refuses every operation on the request of another student with 404 STUDENT_FEEDBACK_NOT_FOUND', async () => {
      await expectEveryOperationRefused({ studentId: OTHER_STUDENT_ID }, 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('refuses every operation on an answered request with 409 STUDENT_FEEDBACK_ALREADY_SUBMITTED', async () => {
      request.status = StudentFeedbackStatus.ANSWERED;
      request.submittedAt = NOW;

      await expectEveryOperationRefused({}, 'ALREADY_SUBMITTED', HTTP_CONFLICT);
    });

    it('refuses every operation after the answer window with 409 STUDENT_FEEDBACK_EXPIRED', async () => {
      await expectEveryOperationRefused({ now: AFTER_WINDOW }, 'EXPIRED', HTTP_CONFLICT);
    });

    it('refuses every operation on a request marked expired with 409 STUDENT_FEEDBACK_EXPIRED', async () => {
      request.status = StudentFeedbackStatus.EXPIRED;

      await expectEveryOperationRefused({ now: AFTER_WINDOW }, 'EXPIRED', HTTP_CONFLICT);
    });

    it('refuses every operation on a request that did not ask for photos with 409 STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED', async () => {
      request.requestsPhotos = false;

      await expectEveryOperationRefused({}, 'PHOTOS_NOT_REQUESTED', HTTP_CONFLICT);
    });

    it('refuses every operation on a request created before the photos existed with 409 STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED', async () => {
      delete request.requestsPhotos;

      await expectEveryOperationRefused({}, 'PHOTOS_NOT_REQUESTED', HTTP_CONFLICT);
    });

    it('accepts the three operations on an open request that asked for photos', async () => {
      for (const [, run] of photoOperations(request.id, STUDENT_ID, NOW)) await expect(run()).resolves.not.toThrow();
    });
  });
});
