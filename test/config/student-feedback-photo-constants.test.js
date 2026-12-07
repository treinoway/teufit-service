import { describe, expect, it } from 'vitest';
import config from '../../config/index.js';
import * as constants from '../../src/constants/student-feedback.js';
import enUS from '../../src/i18n/locales/en-US.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import {
  PHOTO_CONTENT_TYPE,
  PHOTO_KEY_PREFIX,
  PHOTO_MAX_SIZE_BYTES,
  PHOTO_READ_URL_EXPIRES_SECONDS,
  PHOTO_UPLOAD_METHOD,
  PHOTO_UPLOAD_URL_EXPIRES_SECONDS,
  POSES_IN_CAPTURE_ORDER,
  Pose,
  Source,
} from '../helpers/student-feedback-photo-world.js';

const POSE_NAMESPACE = 'studentFeedbackPhotoPose';
const PHOTO_CONFIG_FIELD = 'photosEnabled';
const UPLOAD_URLS_PER_MINUTE = 30;
const PT_BR_POSE_LABELS = Object.freeze({
  [Pose.LEFT]: 'Lado esquerdo',
  [Pose.RIGHT]: 'Lado direito',
  [Pose.FRONT]: 'Frente',
  [Pose.BACK]: 'Costas',
  [Pose.FREE]: 'Pose livre',
});
const NEW_ERRORS = Object.freeze([
  ['PHOTOS_NOT_REQUESTED', 'STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED', 'studentFeedback.photosNotRequested'],
  ['PHOTO_INVALID_KEY', 'STUDENT_FEEDBACK_PHOTO_INVALID_KEY', 'studentFeedback.photoInvalidKey'],
  ['PHOTO_NOT_FOUND', 'STUDENT_FEEDBACK_PHOTO_NOT_FOUND', 'studentFeedback.photoNotFound'],
]);
const SHIPPED_ERRORS = Object.freeze([
  ['NOT_FOUND', 'STUDENT_FEEDBACK_NOT_FOUND', 'studentFeedback.notFound'],
  ['EXPIRED', 'STUDENT_FEEDBACK_EXPIRED', 'studentFeedback.expired'],
  ['ALREADY_SUBMITTED', 'STUDENT_FEEDBACK_ALREADY_SUBMITTED', 'studentFeedback.alreadySubmitted'],
]);

describe('student feedback photo constants', () => {
  describe('poses and sources', () => {
    it('declares the five poses', () => {
      expect(constants.StudentFeedbackPhotoPose).toEqual(Pose);
    });

    it('lists the poses in capture order', () => {
      expect(constants.studentFeedbackPhotoPoseValues).toEqual(POSES_IN_CAPTURE_ORDER);
    });

    it('declares the two sources', () => {
      expect(constants.StudentFeedbackPhotoSource).toEqual(Source);
      expect(constants.studentFeedbackPhotoSourceValues).toEqual([Source.CAMERA, Source.GALLERY]);
    });
  });

  describe('upload and storage limits', () => {
    it('accepts JPEG only', () => {
      expect(constants.STUDENT_FEEDBACK_PHOTO_CONTENT_TYPE).toBe(PHOTO_CONTENT_TYPE);
    });

    it('caps a photo at 5 MB', () => {
      expect(constants.STUDENT_FEEDBACK_PHOTO_MAX_SIZE_BYTES).toBe(PHOTO_MAX_SIZE_BYTES);
    });

    it('stores the photos under the feedback-photos/ prefix', () => {
      expect(constants.STUDENT_FEEDBACK_PHOTO_KEY_PREFIX).toBe(PHOTO_KEY_PREFIX);
    });

    it('signs the read URLs for one hour', () => {
      expect(constants.STUDENT_FEEDBACK_PHOTO_READ_URL_EXPIRES_SECONDS).toBe(PHOTO_READ_URL_EXPIRES_SECONDS);
    });

    it('signs the upload URLs for 15 minutes with the PUT method', () => {
      expect(constants.STUDENT_FEEDBACK_PHOTO_UPLOAD_URL_EXPIRES_SECONDS).toBe(PHOTO_UPLOAD_URL_EXPIRES_SECONDS);
      expect(constants.STUDENT_FEEDBACK_PHOTO_UPLOAD_METHOD).toBe(PHOTO_UPLOAD_METHOD);
    });

    it('limits the upload URLs to 30 per minute', () => {
      expect(config.rateLimit.studentFeedback?.photoUploadUrl).toEqual({ max: UPLOAD_URLS_PER_MINUTE, timeWindow: '1 minute' });
    });
  });

  describe('config field', () => {
    it('adds photosEnabled to the config fields', () => {
      expect(constants.STUDENT_FEEDBACK_CONFIG_FIELDS).toContain(PHOTO_CONFIG_FIELD);
    });

    it('defaults photosEnabled to false', () => {
      expect(constants.DEFAULT_STUDENT_FEEDBACK_CONFIG[PHOTO_CONFIG_FIELD]).toBe(false);
    });
  });

  describe('error codes', () => {
    it.each(NEW_ERRORS)('declares %s as %s with the message code %s', (key, error, messageCode) => {
      expect(constants.StudentFeedbackErrorCode[key]).toBe(error);
      expect(constants.StudentFeedbackMessageCode[key]).toBe(messageCode);
    });

    it.each(SHIPPED_ERRORS)('keeps the shipped %s as %s with the message code %s', (key, error, messageCode) => {
      expect(constants.StudentFeedbackErrorCode[key]).toBe(error);
      expect(constants.StudentFeedbackMessageCode[key]).toBe(messageCode);
    });

    it.each(NEW_ERRORS)('translates %s in pt-BR and en-US', (_key, _error, messageCode) => {
      expect(ptBR.errors[messageCode]).toEqual(expect.any(String));
      expect(enUS.errors[messageCode]).toEqual(expect.any(String));
      expect(enUS.errors[messageCode]).not.toBe(ptBR.errors[messageCode]);
    });
  });

  describe('pose labels', () => {
    it('labels every pose in pt-BR as the app shows them', () => {
      expect(ptBR.categorical[POSE_NAMESPACE]).toEqual(PT_BR_POSE_LABELS);
    });

    it.each(POSES_IN_CAPTURE_ORDER)('labels the pose %s in en-US', (pose) => {
      expect(enUS.categorical[POSE_NAMESPACE]?.[pose]).toEqual(expect.any(String));
    });
  });
});
