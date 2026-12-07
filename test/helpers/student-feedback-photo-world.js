/**
 * Evolution-photo fixtures over the in-memory Prisma stand-in of the student feedbacks.
 *
 * The base world models the photo table and its relation with the request (`orderBy` on a relation
 * is not modelled); this file holds the contract values and seeds requests and photos, so the tests
 * assert what is stored and returned instead of the shape of each query.
 */

import { vi } from 'vitest';
import {
  OTHER_STUDENT_ID,
  OTHER_TRAINER_ID,
  STUDENT_ID,
  TEMPLATE_ID,
  TRAINER_ID,
  createFeedbackWorld,
  seedConfig,
  seedLink,
  seedRequest,
} from './student-feedback-world.js';

export const PHOTO_MODEL = 'studentFeedbackPhoto';
export const REQUEST_MODEL = 'studentFeedbackRequest';
export const CONFIG_MODEL = 'studentFeedbackConfig';

// Contract values of the photos; test/config/student-feedback-photo-constants.test.js proves the constants of the service match them
export const PHOTO_KEY_PREFIX = 'feedback-photos/';
export const PHOTO_CONTENT_TYPE = 'image/jpeg';
export const PHOTO_MAX_SIZE_BYTES = 5 * 1024 * 1024;
export const PHOTO_READ_URL_EXPIRES_SECONDS = 3600;
export const PHOTO_UPLOAD_URL_EXPIRES_SECONDS = 900;
export const PHOTO_UPLOAD_METHOD = 'PUT';
export const Pose = Object.freeze({ LEFT: 'left', RIGHT: 'right', FRONT: 'front', BACK: 'back', FREE: 'free' });
export const POSES_IN_CAPTURE_ORDER = Object.freeze([Pose.LEFT, Pose.RIGHT, Pose.FRONT, Pose.BACK, Pose.FREE]);
export const Source = Object.freeze({ CAMERA: 'camera', GALLERY: 'gallery' });

export const SIGNED_PUT_URL = 'https://bucket.example/signed-put';

/**
 * World of the base fixture (two trainers, two students, the general template) for the photo tests.
 *
 * @returns {{ prisma: object, seed: Function, rows: Function, setClock: Function }}
 */
export function createPhotoWorld() {
  return createFeedbackWorld();
}

/**
 * Storage key of a photo of a request: the prefix of the student and the request plus a file name.
 *
 * @param {string} requestId
 * @param {string} name - file name without extension
 * @param {string} [studentId]
 * @returns {string}
 */
export function photoKey(requestId, name, studentId = STUDENT_ID) {
  return `${PHOTO_KEY_PREFIX}${studentId}/${requestId}/${name}.jpg`;
}

// Seeds a request that asks for photos; pending and of the main trainer and student unless overridden
export function seedPhotoRequest(world, overrides) {
  return seedRequest(world, { requestsPhotos: true, ...overrides });
}

// Seeds an answered request that asked for photos, submitted one hour after it was sent
export function seedAnsweredPhotoRequest(world, { sentAt, ...overrides }) {
  return seedPhotoRequest(world, {
    sentAt,
    status: 'answered',
    submittedAt: new Date(sentAt.getTime() + 3600000),
    overallIndex: 80,
    band: 'good',
    pillarScores: { training_adherence: 80 },
    ...overrides,
  });
}

/**
 * Seeds the photo of a pose of a request; taken with the camera and stored under the request's own prefix unless overridden.
 *
 * @param {object} world
 * @param {{ id: string, studentId: string }} request - stored request row
 * @param {string} pose
 * @param {{ fileKey?: string, source?: string, createdAt?: Date }} [overrides]
 * @returns {object} the stored photo row
 */
export function seedPhoto(world, request, pose, overrides = {}) {
  return world.seed(PHOTO_MODEL, {
    requestId: request.id,
    pose,
    fileKey: photoKey(request.id, `seeded-${pose}`, request.studentId),
    source: Source.CAMERA,
    sizeBytes: null,
    ...overrides,
  });
}

// Stored photo rows of a request
export function photosOf(world, requestId) {
  return world.rows(PHOTO_MODEL).filter((row) => row.requestId === requestId);
}

// Stored photo row of a pose of a request, or undefined
export function photoOf(world, requestId, pose) {
  return photosOf(world, requestId).find((row) => row.pose === pose);
}

// Storage handler stand-in that signs every upload with the same URL and records the deletions
export function createStorage() {
  return {
    getSignedPutUrl: vi.fn().mockResolvedValue(SIGNED_PUT_URL),
    deleteFile: vi.fn().mockResolvedValue(undefined),
  };
}

// Storage keys the handler was asked to delete, in call order
export function deletedKeys(storage) {
  return storage.deleteFile.mock.calls.map(([{ key }]) => key);
}

export { OTHER_STUDENT_ID, OTHER_TRAINER_ID, STUDENT_ID, TEMPLATE_ID, TRAINER_ID, seedConfig, seedLink };
