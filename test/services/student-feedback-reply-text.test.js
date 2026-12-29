import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveReply } from '../../src/services/student-feedback-reply-service.js';
import { StudentFeedbackErrorCode } from '../../src/constants/student-feedback.js';
import { TRAINER_ID, createFeedbackWorld, seedAnsweredRequest, seedLink } from '../helpers/student-feedback-world.js';

const REPLY_MODEL = 'studentFeedbackReply';
const HTTP_BAD_REQUEST = 400;
const LINKED_AT = new Date('2026-11-01T15:00:00Z');
const SENT_AT = new Date('2026-12-01T12:00:00Z');
const NOW = new Date('2026-12-02T15:00:00Z');
const BLANK_TEXT = '   ';
const FAMILY_EMOJI = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';

// Error the promise rejects with, or null when it resolves
function rejectionOf(promise) {
  return promise.then(
    () => null,
    (caught) => caught,
  );
}

// Parts of a validation error that clients rely on
function contractOf({ httpStatus, error, messageCode, details }) {
  return { httpStatus, error, messageCode, details: details.map((detail) => ({ field: detail.field, messageCode: detail.messageCode })) };
}

describe('student feedback reply text', () => {
  let world;
  let request;
  let emailSender;

  function reply(text) {
    return saveReply(world.prisma, emailSender, { trainerId: TRAINER_ID, requestId: request.id, authorUserId: `${TRAINER_ID}-user`, text }, NOW);
  }

  beforeEach(() => {
    world = createFeedbackWorld();
    world.setClock(NOW);
    seedLink(world, { createdAt: LINKED_AT });
    request = seedAnsweredRequest(world, { sentAt: SENT_AT });
    emailSender = { sendStudentFeedbackReplyEmail: vi.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) };
  });

  it.each([
    ['with a NUL character at the end', 'ok\u0000'],
    ['with a NUL character in the middle', 'o\u0000k'],
    ['made only of a NUL character', '\u0000'],
    ['made only of zero-width spaces', '\u200B\u200B'],
    ['made only of a zero-width joiner', '\u200D'],
    ['made only of a byte order mark', '\uFEFF'],
    ['mixing invisible characters and blanks', ' \u200B \u200D\n\uFEFF\t'],
  ])('refuses a text %s like a blank one, storing and sending nothing', async (_scenario, text) => {
    const blankError = await rejectionOf(reply(BLANK_TEXT));

    const error = await rejectionOf(reply(text));

    expect(error).not.toBeNull();
    expect(error.httpStatus).toBe(HTTP_BAD_REQUEST);
    expect(contractOf(error)).toEqual(contractOf(blankError));
    expect(world.rows(REPLY_MODEL)).toHaveLength(0);
    expect(request.readAt).toBeNull();
    expect(emailSender.sendStudentFeedbackReplyEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['with an emoji joined by zero-width joiners', `Ótima semana ${FAMILY_EMOJI} vamos subir a carga`],
    ['made only of such an emoji', FAMILY_EMOJI],
  ])('accepts a text %s, unchanged', async (_scenario, text) => {
    const result = await reply(text);

    expect(result.trainerReply.text).toBe(text);
    expect(world.rows(REPLY_MODEL)[0].text).toBe(text);
  });
});

describe('student feedback error codes', () => {
  it('are exactly the ones of the contract', () => {
    expect(StudentFeedbackErrorCode).toEqual({
      NOT_FOUND: 'STUDENT_FEEDBACK_NOT_FOUND',
      EXPIRED: 'STUDENT_FEEDBACK_EXPIRED',
      ALREADY_SUBMITTED: 'STUDENT_FEEDBACK_ALREADY_SUBMITTED',
      ALREADY_PENDING: 'STUDENT_FEEDBACK_ALREADY_PENDING',
      REQUIRED_ANSWER_MISSING: 'STUDENT_FEEDBACK_REQUIRED_ANSWER_MISSING',
      INVALID_ANSWER: 'STUDENT_FEEDBACK_INVALID_ANSWER',
      PHOTOS_NOT_REQUESTED: 'STUDENT_FEEDBACK_PHOTOS_NOT_REQUESTED',
      PHOTO_INVALID_KEY: 'STUDENT_FEEDBACK_PHOTO_INVALID_KEY',
      PHOTO_NOT_FOUND: 'STUDENT_FEEDBACK_PHOTO_NOT_FOUND',
      NOT_ANSWERED: 'STUDENT_FEEDBACK_NOT_ANSWERED',
    });
  });
});
