import { describe, expect, it } from 'vitest';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { REPLY_MAX_LENGTH, StudentFeedbackErrorCode, StudentFeedbackMessageCode } from '../../src/constants/student-feedback.js';

const NOT_ANSWERED_ERROR_CODE = 'STUDENT_FEEDBACK_NOT_ANSWERED';
const NOT_ANSWERED_MESSAGE_CODE = 'studentFeedback.notAnswered';
const CONTRACT_REPLY_MAX_LENGTH = 2000;

describe('student feedback reply: constants and translations', () => {
  it('names the error of a reply to a feedback without answers', () => {
    expect(StudentFeedbackErrorCode.NOT_ANSWERED).toBe(NOT_ANSWERED_ERROR_CODE);
    expect(StudentFeedbackMessageCode.NOT_ANSWERED).toBe(NOT_ANSWERED_MESSAGE_CODE);
  });

  it('limits a reply to 2000 characters', () => {
    expect(REPLY_MAX_LENGTH).toBe(CONTRACT_REPLY_MAX_LENGTH);
  });

  it.each([
    ['pt-BR', ptBR],
    ['en-US', enUS],
  ])('translates the error in %s', (_language, locale) => {
    expect(locale.errors[NOT_ANSWERED_MESSAGE_CODE]).toEqual(expect.stringMatching(/\S/));
  });

  it('does not reuse the pt-BR text in en-US', () => {
    expect(enUS.errors[NOT_ANSWERED_MESSAGE_CODE]).toBeDefined();
    expect(enUS.errors[NOT_ANSWERED_MESSAGE_CODE]).not.toBe(ptBR.errors[NOT_ANSWERED_MESSAGE_CODE]);
  });
});
