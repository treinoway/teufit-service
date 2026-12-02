import { describe, expect, it } from 'vitest';
import { buildPhotoKeyPrefix, buildStudentPhotoKeyPrefix } from '../../src/helpers/student-feedback-photo.js';
import { STUDENT_FEEDBACK_PHOTO_KEY_PREFIX } from '../../src/constants/student-feedback.js';

const STUDENT_ID = 'student-1';
const LOOKALIKE_STUDENT_ID = 'student-10';
const REQUEST_ID = 'request-1';
const OTHER_REQUEST_ID = 'request-2';

describe('buildStudentPhotoKeyPrefix', () => {
  it('should join the photo prefix and the student, ending with a slash', () => {
    expect(buildStudentPhotoKeyPrefix(STUDENT_ID)).toBe(`${STUDENT_FEEDBACK_PHOTO_KEY_PREFIX}${STUDENT_ID}/`);
  });

  it('should differ per student', () => {
    expect(buildStudentPhotoKeyPrefix(STUDENT_ID)).not.toBe(buildStudentPhotoKeyPrefix(LOOKALIKE_STUDENT_ID));
  });

  it.each([REQUEST_ID, OTHER_REQUEST_ID])('should be the start of the prefix of request %s of the same student', (requestId) => {
    expect(buildPhotoKeyPrefix(STUDENT_ID, requestId).startsWith(buildStudentPhotoKeyPrefix(STUDENT_ID))).toBe(true);
  });

  it('should not cover the keys of a student whose id only starts with the same characters', () => {
    const lookalikeKey = `${buildPhotoKeyPrefix(LOOKALIKE_STUDENT_ID, REQUEST_ID)}front.jpg`;

    expect(lookalikeKey.startsWith(buildStudentPhotoKeyPrefix(STUDENT_ID))).toBe(false);
  });
});
