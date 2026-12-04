/**
 * Evolution photos of the student feedbacks: storage keys and the shape the services return.
 */

import {
  STUDENT_FEEDBACK_PHOTO_FILE_NAME_PATTERN,
  STUDENT_FEEDBACK_PHOTO_KEY_PREFIX,
  studentFeedbackPhotoPoseValues,
} from '../constants/student-feedback.js';

/**
 * Storage prefix every feedback photo key of a student starts with, attached to a row or not.
 *
 * @param {string} studentId - User.id
 * @returns {string}
 */
export function buildStudentPhotoKeyPrefix(studentId) {
  return `${STUDENT_FEEDBACK_PHOTO_KEY_PREFIX}${studentId}/`;
}

/**
 * Storage prefix every photo key of a request must start with.
 *
 * @param {string} studentId - User.id
 * @param {string} requestId
 * @returns {string}
 */
export function buildPhotoKeyPrefix(studentId, requestId) {
  return `${buildStudentPhotoKeyPrefix(studentId)}${requestId}/`;
}

/**
 * Whether a key is a plain JPEG file directly under the prefix of the student and the request.
 *
 * @param {string} studentId - User.id
 * @param {string} requestId
 * @param {unknown} key
 * @returns {boolean}
 */
export function isOwnPhotoKey(studentId, requestId, key) {
  const prefix = buildPhotoKeyPrefix(studentId, requestId);
  return typeof key === 'string' && key.startsWith(prefix) && STUDENT_FEEDBACK_PHOTO_FILE_NAME_PATTERN.test(key.slice(prefix.length));
}

/**
 * Photo as the services return it: the route signs fileKey into the url sibling.
 *
 * @param {{ pose: string, fileKey: string, source: string, createdAt: Date }} row - stored StudentFeedbackPhoto
 * @returns {{ pose: string, fileKey: string, source: string, takenAt: Date }}
 */
export function toPhoto(row) {
  return { pose: row.pose, fileKey: row.fileKey, source: row.source, takenAt: row.createdAt };
}

/**
 * Copy of a list of photos (rows or returned photos) in capture order of the poses.
 *
 * @template {{ pose: string }} T
 * @param {T[]} photos
 * @returns {T[]}
 */
export function inCaptureOrder(photos) {
  return [...photos].sort((left, right) => studentFeedbackPhotoPoseValues.indexOf(left.pose) - studentFeedbackPhotoPoseValues.indexOf(right.pose));
}
