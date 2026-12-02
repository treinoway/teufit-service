import { describe, expect, it } from 'vitest';
import { buildPhotoKeyPrefix, inCaptureOrder, isOwnPhotoKey, toPhoto } from '../../src/helpers/student-feedback-photo.js';
import {
  STUDENT_FEEDBACK_PHOTO_KEY_PREFIX,
  StudentFeedbackPhotoPose,
  StudentFeedbackPhotoSource,
  studentFeedbackPhotoPoseValues,
} from '../../src/constants/student-feedback.js';

const STUDENT_ID = 'student-ana';
const OTHER_STUDENT_ID = 'student-bruno';
const REQUEST_ID = 'request-1';
const OTHER_REQUEST_ID = 'request-2';
const OWN_PREFIX = `${STUDENT_FEEDBACK_PHOTO_KEY_PREFIX}${STUDENT_ID}/${REQUEST_ID}/`;
const FILE_NAME = 'front-pose_01.jpg';
const CREATED_AT = new Date('2026-11-08T18:00:00Z');
const [FIRST_POSE, SECOND_POSE, THIRD_POSE] = studentFeedbackPhotoPoseValues;

// Stored photo row of a pose, with columns the services never return
function photoRow(pose) {
  return { id: `photo-${pose}`, requestId: REQUEST_ID, pose, fileKey: `${OWN_PREFIX}${pose}.jpg`, source: StudentFeedbackPhotoSource.CAMERA, sizeBytes: null, createdAt: CREATED_AT };
}

describe('student feedback photo helpers', () => {
  describe('buildPhotoKeyPrefix', () => {
    it('joins the photo prefix, the student and the request, ending with a slash', () => {
      expect(buildPhotoKeyPrefix(STUDENT_ID, REQUEST_ID)).toBe(OWN_PREFIX);
    });

    it('differs per student and per request', () => {
      const prefixes = new Set([
        buildPhotoKeyPrefix(STUDENT_ID, REQUEST_ID),
        buildPhotoKeyPrefix(OTHER_STUDENT_ID, REQUEST_ID),
        buildPhotoKeyPrefix(STUDENT_ID, OTHER_REQUEST_ID),
      ]);

      expect(prefixes.size).toBe(3);
    });
  });

  describe('isOwnPhotoKey', () => {
    it('accepts a JPEG file directly under the prefix of the student and the request', () => {
      expect(isOwnPhotoKey(STUDENT_ID, REQUEST_ID, `${OWN_PREFIX}${FILE_NAME}`)).toBe(true);
    });

    it.each([
      ['the prefix of another student', `${buildPhotoKeyPrefix(OTHER_STUDENT_ID, REQUEST_ID)}${FILE_NAME}`],
      ['the prefix of another request', `${buildPhotoKeyPrefix(STUDENT_ID, OTHER_REQUEST_ID)}${FILE_NAME}`],
      ['the bare prefix', OWN_PREFIX],
      ['a nested path', `${OWN_PREFIX}nested/${FILE_NAME}`],
      ['a traversal', `${OWN_PREFIX}../${FILE_NAME}`],
      ['a prefix lookalike without the slash', `${OWN_PREFIX.slice(0, -1)}${FILE_NAME}`],
      ['a leading slash', `/${OWN_PREFIX}${FILE_NAME}`],
      ['another extension', `${OWN_PREFIX}photo.png`],
      ['an upper-case extension', `${OWN_PREFIX}photo.JPG`],
      ['a space in the name', `${OWN_PREFIX}my photo.jpg`],
      ['a dot in the name', `${OWN_PREFIX}photo.v2.jpg`],
      ['a line break after the extension', `${OWN_PREFIX}photo.jpg\n`],
      ['an empty string', ''],
    ])('refuses %s', (_scenario, key) => {
      expect(isOwnPhotoKey(STUDENT_ID, REQUEST_ID, key)).toBe(false);
    });

    it.each([
      ['undefined', undefined],
      ['null', null],
      ['a number', 42],
      ['an object', { key: `${OWN_PREFIX}${FILE_NAME}` }],
      ['an array holding a valid key', [`${OWN_PREFIX}${FILE_NAME}`]],
    ])('refuses %s instead of throwing', (_scenario, key) => {
      expect(isOwnPhotoKey(STUDENT_ID, REQUEST_ID, key)).toBe(false);
    });
  });

  describe('toPhoto', () => {
    it('returns only the pose, the key, the source and createdAt as takenAt', () => {
      expect(toPhoto(photoRow(StudentFeedbackPhotoPose.FRONT))).toEqual({
        pose: StudentFeedbackPhotoPose.FRONT,
        fileKey: `${OWN_PREFIX}${StudentFeedbackPhotoPose.FRONT}.jpg`,
        source: StudentFeedbackPhotoSource.CAMERA,
        takenAt: CREATED_AT,
      });
    });
  });

  describe('inCaptureOrder', () => {
    it('sorts the photos by the capture order of the poses', () => {
      const shuffled = [...studentFeedbackPhotoPoseValues].reverse().map(photoRow);

      expect(inCaptureOrder(shuffled).map((photo) => photo.pose)).toEqual(studentFeedbackPhotoPoseValues);
    });

    it('keeps the order of a partial list without inventing the missing poses', () => {
      const ordered = inCaptureOrder([photoRow(THIRD_POSE), photoRow(FIRST_POSE)]);

      expect(ordered.map((photo) => photo.pose)).toEqual([FIRST_POSE, THIRD_POSE]);
    });

    it('returns a copy and leaves the given list untouched', () => {
      const given = [photoRow(SECOND_POSE), photoRow(FIRST_POSE)];

      const ordered = inCaptureOrder(given);

      expect(ordered).not.toBe(given);
      expect(given.map((photo) => photo.pose)).toEqual([SECOND_POSE, FIRST_POSE]);
    });

    it('returns an empty list for an empty list', () => {
      expect(inCaptureOrder([])).toEqual([]);
    });
  });
});
