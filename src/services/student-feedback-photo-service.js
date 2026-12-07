/**
 * Evolution photos of a student feedback: the presigned upload, attaching an uploaded photo to a pose and removing it.
 * Photos only change while the request is open, under the same row lock as the draft saves and the submit.
 */

import { randomUUID } from 'node:crypto';
import {
  STUDENT_FEEDBACK_PHOTO_EXTENSION,
  STUDENT_FEEDBACK_PHOTO_UPLOAD_METHOD,
  STUDENT_FEEDBACK_PHOTO_UPLOAD_URL_EXPIRES_SECONDS,
} from '../constants/student-feedback.js';
import { lockStudentFeedbackRequestForUpdate } from '../helpers/row-locks.js';
import { buildPhotoKeyPrefix, isOwnPhotoKey, toPhoto } from '../helpers/student-feedback-photo.js';
import { assertRequestOpen, notFoundError, photoInvalidKeyError, photoNotFoundError, photosNotRequestedError } from './student-feedback-shared.js';

const MS_PER_SECOND = 1000;
const REQUEST_GUARD_SELECT = Object.freeze({ id: true, studentId: true, status: true, expiresAt: true, requestsPhotos: true });

// Request of the student that accepts photos right now: 404 unless theirs, 409 once answered or expired, 409 when it did not ask for photos
async function requirePhotoRequest(prisma, studentId, requestId, now) {
  const request = await prisma.studentFeedbackRequest.findFirst({ where: { id: requestId, studentId }, select: REQUEST_GUARD_SELECT });
  if (!request) throw notFoundError();
  assertRequestOpen(request, now);
  if (request.requestsPhotos !== true) throw photosNotRequestedError();
  return request;
}

// The request read again under its row lock, so a photo change and the submit of one request never interleave
async function lockPhotoRequest(tx, studentId, requestId, now) {
  await lockStudentFeedbackRequestForUpdate(tx, requestId);
  return requirePhotoRequest(tx, studentId, requestId, now);
}

// Deletes a photo object from storage without ever failing the operation that replaced or removed it
async function deleteObjectSafely(storage, key) {
  try {
    await storage.deleteFile({ key });
  } catch {
    // why: the row is already gone; an object left behind is unreachable and is the accepted cost of not failing the student's request.
    return;
  }
}

// Throws when the key already holds the photo of another pose of the request, whose object a later replace would delete
async function assertKeyFreeForPose(tx, requestId, { pose, key }) {
  const taken = await tx.studentFeedbackPhoto.findFirst({ where: { requestId, fileKey: key, pose: { not: pose } }, select: { id: true } });
  if (taken) throw photoInvalidKeyError();
}

// Stores the photo of the pose under the row lock of the request and returns it with the key it replaced (null when the pose had none)
function storePhoto(prisma, { studentId, requestId, pose, key, source, now }) {
  return prisma.$transaction(async (tx) => {
    await lockPhotoRequest(tx, studentId, requestId, now);
    await assertKeyFreeForPose(tx, requestId, { pose, key });
    const requestId_pose = { requestId, pose };
    const previous = await tx.studentFeedbackPhoto.findUnique({ where: { requestId_pose }, select: { fileKey: true } });
    const stored = await tx.studentFeedbackPhoto.upsert({
      where: { requestId_pose },
      update: { fileKey: key, source, createdAt: now },
      create: { requestId, pose, fileKey: key, source, createdAt: now },
    });
    return { stored, replacedKey: previous?.fileKey ?? null };
  });
}

// Deletes the photo row of the pose under the row lock of the request and returns its storage key; 404 when the pose has no photo
function deletePhotoRow(prisma, { studentId, requestId, pose, now }) {
  return prisma.$transaction(async (tx) => {
    await lockPhotoRequest(tx, studentId, requestId, now);
    const requestId_pose = { requestId, pose };
    const photo = await tx.studentFeedbackPhoto.findUnique({ where: { requestId_pose }, select: { fileKey: true } });
    if (!photo) throw photoNotFoundError();
    await tx.studentFeedbackPhoto.delete({ where: { requestId_pose } });
    return photo.fileKey;
  });
}

/**
 * Issues a presigned PUT descriptor so the app uploads one photo straight to storage, under the prefix of the student and the request.
 *
 * @param {object} prisma
 * @param {{ getSignedPutUrl: Function }} storage - S3 handler
 * @param {string} studentId - User.id
 * @param {string} requestId - 404 unless the student's, 409 when answered, expired or not asking for photos
 * @param {{ pose: string, contentType: string, sizeBytes: number }} body - already schema-validated; the pose is not part of the key
 * @param {Date} [now]
 * @returns {Promise<{ key: string, uploadUrl: string, method: string, headers: object, expiresAt: string }>}
 */
export async function createPhotoUploadUrl(prisma, storage, studentId, requestId, { contentType, sizeBytes }, now = new Date()) {
  const request = await requirePhotoRequest(prisma, studentId, requestId, now);
  const key = `${buildPhotoKeyPrefix(studentId, request.id)}${randomUUID()}.${STUDENT_FEEDBACK_PHOTO_EXTENSION}`;
  const uploadUrl = await storage.getSignedPutUrl({
    key,
    contentType,
    contentLength: sizeBytes,
    expiresIn: STUDENT_FEEDBACK_PHOTO_UPLOAD_URL_EXPIRES_SECONDS,
  });
  return {
    key,
    uploadUrl,
    method: STUDENT_FEEDBACK_PHOTO_UPLOAD_METHOD,
    headers: { 'Content-Type': contentType },
    expiresAt: new Date(now.getTime() + STUDENT_FEEDBACK_PHOTO_UPLOAD_URL_EXPIRES_SECONDS * MS_PER_SECOND).toISOString(),
  };
}

/**
 * Attaches an uploaded photo to a pose of the request, replacing the photo the pose had and deleting its object from storage (best effort).
 *
 * @param {object} prisma
 * @param {{ deleteFile: Function }} storage - S3 handler
 * @param {string} studentId - User.id
 * @param {string} requestId - 404 unless the student's, 409 when answered, expired or not asking for photos
 * @param {{ pose: string, key: string, source: string }} input - key: 400 STUDENT_FEEDBACK_PHOTO_INVALID_KEY unless a file under the request's own prefix that no other pose uses
 * @param {Date} [now]
 * @returns {Promise<{ pose: string, fileKey: string, source: string, takenAt: Date }>}
 */
export async function attachPhoto(prisma, storage, studentId, requestId, { pose, key, source }, now = new Date()) {
  const request = await requirePhotoRequest(prisma, studentId, requestId, now);
  if (!isOwnPhotoKey(studentId, request.id, key)) throw photoInvalidKeyError();
  const { stored, replacedKey } = await storePhoto(prisma, { studentId, requestId: request.id, pose, key, source, now });
  if (replacedKey && replacedKey !== key) await deleteObjectSafely(storage, replacedKey);
  return toPhoto(stored);
}

/**
 * Removes the photo of a pose of the request and deletes its object from storage (best effort).
 *
 * @param {object} prisma
 * @param {{ deleteFile: Function }} storage - S3 handler
 * @param {string} studentId - User.id
 * @param {string} requestId - 404 unless the student's, 409 when answered, expired or not asking for photos
 * @param {string} pose - 404 STUDENT_FEEDBACK_PHOTO_NOT_FOUND when the pose has no photo
 * @param {Date} [now]
 * @returns {Promise<void>}
 */
export async function removePhoto(prisma, storage, studentId, requestId, pose, now = new Date()) {
  const request = await requirePhotoRequest(prisma, studentId, requestId, now);
  const removedKey = await deletePhotoRow(prisma, { studentId, requestId: request.id, pose, now });
  await deleteObjectSafely(storage, removedKey);
}
