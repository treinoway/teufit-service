import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markReplySeen, saveReply } from '../../src/services/student-feedback-reply-service.js';
import { countUnread } from '../../src/services/student-feedback-trainer-service.js';
import {
  REPLY_MAX_LENGTH,
  StudentFeedbackErrorCode,
  StudentFeedbackMessageCode,
  StudentFeedbackStatus,
} from '../../src/constants/student-feedback.js';
import {
  OTHER_STUDENT_ID,
  OTHER_TRAINER_ID,
  STUDENT_ID,
  TRAINER_ID,
  createFeedbackWorld,
  seedAnsweredRequest,
  seedLink,
  seedReply,
  seedRequest,
  seedUser,
} from '../helpers/student-feedback-world.js';

const HOUR_MS = 3600000;
const REPLY_MODEL = 'studentFeedbackReply';
const LINK_MODEL = 'trainerStudent';
const HTTP_BAD_REQUEST = 400;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const LINKED_AT = new Date('2026-11-01T15:00:00Z');
const SENT_AT = new Date('2026-12-01T12:00:00Z');
const NOW = new Date('2026-12-02T15:00:00Z');
const LATER = new Date(NOW.getTime() + HOUR_MS);
const EVEN_LATER = new Date(NOW.getTime() + 2 * HOUR_MS);
const TRAINER_USER_ID = `${TRAINER_ID}-user`;
const COLLABORATOR_USER_ID = 'collaborator-bia';
const TRAINER_NAME = 'Rafael Silva';
const STUDENT_EMAIL = `${STUDENT_ID}@example.com`;
const UNKNOWN_ID = 'request-unknown';
const TEXT = 'Ótima semana, vamos subir a carga do agachamento';
const EDITED_TEXT = 'Vamos manter a carga e cuidar do sono';

// Awaits the rejection and asserts the student-feedback error of the given key and HTTP status
async function expectFeedbackError(promise, key, httpStatus) {
  const error = await promise.then(
    () => null,
    (caught) => caught,
  );
  expect(error).not.toBeNull();
  expect(error.httpStatus).toBe(httpStatus);
  expect(error.error).toBe(StudentFeedbackErrorCode[key]);
  expect(error.messageCode).toBe(StudentFeedbackMessageCode[key]);
}

describe('student feedback reply service', () => {
  let world;
  let request;
  let emailSender;

  function reply({ now = NOW, logger = null, ...input } = {}) {
    return saveReply(world.prisma, emailSender, { trainerId: TRAINER_ID, requestId: request.id, authorUserId: TRAINER_USER_ID, text: TEXT, ...input }, now, logger);
  }

  function studentRow() {
    return world.rows('user').find((user) => user.id === STUDENT_ID);
  }

  beforeEach(() => {
    world = createFeedbackWorld();
    world.setClock(NOW);
    seedLink(world, { createdAt: LINKED_AT });
    seedLink(world, { trainerId: OTHER_TRAINER_ID, studentId: OTHER_STUDENT_ID, createdAt: LINKED_AT });
    request = seedAnsweredRequest(world, { sentAt: SENT_AT });
    emailSender = { sendStudentFeedbackReplyEmail: vi.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) };
  });

  describe('saveReply: first reply', () => {
    it('returns the reply, never edited and not seen, and the feedback as read now', async () => {
      const result = await reply();

      expect(result).toEqual({
        id: request.id,
        readAt: NOW,
        trainerReply: { text: TEXT, createdAt: NOW, updatedAt: null, seenAt: null },
      });
    });

    it('stores one reply of the feedback', async () => {
      await reply();

      expect(world.rows(REPLY_MODEL)).toEqual([expect.objectContaining({ requestId: request.id, text: TEXT, updatedAt: null, seenAt: null })]);
    });

    it('takes the feedback out of the unread count of the trainer', async () => {
      await reply();

      expect(await countUnread(world.prisma, TRAINER_ID)).toEqual({ count: 0 });
    });

    it('keeps the first read date of a feedback that was already read', async () => {
      const firstRead = new Date(NOW.getTime() - HOUR_MS);
      request.readAt = firstRead;

      const result = await reply();

      expect(result.readAt).toEqual(firstRead);
      expect(request.readAt).toEqual(firstRead);
    });

    it('stores the person who wrote it, a collaborator included, without returning it', async () => {
      seedUser(world, COLLABORATOR_USER_ID, 'Bia');

      const result = await reply({ authorUserId: COLLABORATOR_USER_ID });

      expect(world.rows(REPLY_MODEL)[0].authorUserId).toBe(COLLABORATOR_USER_ID);
      expect(JSON.stringify(result)).not.toContain(COLLABORATOR_USER_ID);
    });

    it('accepts a feedback answered whose window is already over', async () => {
      const afterWindow = new Date(request.expiresAt.getTime() + HOUR_MS);

      const result = await reply({ now: afterWindow });

      expect(result.trainerReply.text).toBe(TEXT);
    });
  });

  describe('saveReply: text', () => {
    it('stores the text without the surrounding blanks', async () => {
      const result = await reply({ text: `  \n${TEXT}\n ` });

      expect(result.trainerReply.text).toBe(TEXT);
      expect(world.rows(REPLY_MODEL)[0].text).toBe(TEXT);
    });

    it.each([
      ['of one character', 'a'],
      ['of the maximum length', 'a'.repeat(REPLY_MAX_LENGTH)],
    ])('accepts a text %s', async (_scenario, text) => {
      const result = await reply({ text });

      expect(result.trainerReply.text).toBe(text);
    });

    it.each([
      ['empty', ''],
      ['blank', ' \n\t '],
      ['longer than the maximum', 'a'.repeat(REPLY_MAX_LENGTH + 1)],
    ])('refuses a text that is %s with 400, storing and sending nothing', async (_scenario, text) => {
      await expect(reply({ text })).rejects.toMatchObject({ httpStatus: HTTP_BAD_REQUEST });

      expect(world.rows(REPLY_MODEL)).toHaveLength(0);
      expect(request.readAt).toBeNull();
      expect(emailSender.sendStudentFeedbackReplyEmail).not.toHaveBeenCalled();
    });

    it('keeps the saved reply when an edit is blank', async () => {
      await reply();

      await expect(reply({ text: '   ', now: LATER })).rejects.toMatchObject({ httpStatus: HTTP_BAD_REQUEST });

      expect(world.rows(REPLY_MODEL)[0]).toMatchObject({ text: TEXT, updatedAt: null });
    });
  });

  describe('saveReply: editing', () => {
    beforeEach(async () => {
      await reply();
    });

    it('replaces the text of the same reply and dates the edit', async () => {
      const result = await reply({ text: EDITED_TEXT, now: LATER });

      expect(result.trainerReply).toEqual({ text: EDITED_TEXT, createdAt: NOW, updatedAt: LATER, seenAt: null });
      expect(world.rows(REPLY_MODEL)).toEqual([expect.objectContaining({ requestId: request.id, text: EDITED_TEXT })]);
    });

    it('sends no second e-mail', async () => {
      await reply({ text: EDITED_TEXT, now: LATER });

      expect(emailSender.sendStudentFeedbackReplyEmail).toHaveBeenCalledTimes(1);
    });

    it('keeps the date on which the student saw it', async () => {
      await markReplySeen(world.prisma, STUDENT_ID, request.id, LATER);

      const result = await reply({ text: EDITED_TEXT, now: EVEN_LATER });

      expect(result.trainerReply.seenAt).toEqual(LATER);
      expect(world.rows(REPLY_MODEL)[0].seenAt).toEqual(LATER);
    });

    it('keeps the read date of the first reply', async () => {
      const result = await reply({ text: EDITED_TEXT, now: LATER });

      expect(result.readAt).toEqual(NOW);
    });
  });

  describe('saveReply: refusals', () => {
    function expectNothingDone(target) {
      expect(world.rows(REPLY_MODEL)).toHaveLength(0);
      expect(target.readAt).toBeNull();
      expect(emailSender.sendStudentFeedbackReplyEmail).not.toHaveBeenCalled();
    }

    it.each([
      ['pending inside its window', StudentFeedbackStatus.PENDING, NOW],
      ['pending past its window', StudentFeedbackStatus.PENDING, new Date('2026-12-20T12:00:00Z')],
      ['expired', StudentFeedbackStatus.EXPIRED, new Date('2026-12-20T12:00:00Z')],
    ])('answers 409 STUDENT_FEEDBACK_NOT_ANSWERED for a feedback %s', async (_scenario, status, now) => {
      const open = seedRequest(world, { sentAt: SENT_AT, status });

      await expectFeedbackError(reply({ requestId: open.id, now }), 'NOT_ANSWERED', HTTP_CONFLICT);

      expectNothingDone(open);
    });

    it('answers 404 for an unknown feedback', async () => {
      await expectFeedbackError(reply({ requestId: UNKNOWN_ID }), 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('answers 404 for a feedback of another trainer', async () => {
      await expectFeedbackError(reply({ trainerId: OTHER_TRAINER_ID }), 'NOT_FOUND', HTTP_NOT_FOUND);

      expectNothingDone(request);
    });

    it('answers 404, not 409, for a pending feedback of another trainer', async () => {
      const open = seedRequest(world, { sentAt: SENT_AT });

      await expectFeedbackError(reply({ trainerId: OTHER_TRAINER_ID, requestId: open.id }), 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('answers 404 of the feedback once the student is no longer linked to the trainer', async () => {
      await world.prisma[LINK_MODEL].deleteMany({ where: { trainerId: TRAINER_ID, studentId: STUDENT_ID } });

      await expectFeedbackError(reply(), 'NOT_FOUND', HTTP_NOT_FOUND);

      expectNothingDone(request);
    });

    it('answers 404 on an edit after the student was unlinked, keeping the saved text', async () => {
      await reply();
      await world.prisma[LINK_MODEL].deleteMany({ where: { trainerId: TRAINER_ID, studentId: STUDENT_ID } });

      await expectFeedbackError(reply({ text: EDITED_TEXT, now: LATER }), 'NOT_FOUND', HTTP_NOT_FOUND);

      expect(world.rows(REPLY_MODEL)[0].text).toBe(TEXT);
    });
  });

  describe('saveReply: e-mail', () => {
    it('tells the student once, naming the trainer', async () => {
      await reply();

      expect(emailSender.sendStudentFeedbackReplyEmail).toHaveBeenCalledTimes(1);
      expect(emailSender.sendStudentFeedbackReplyEmail.mock.calls[0][0]).toMatchObject({
        to: STUDENT_EMAIL,
        studentName: expect.stringContaining('Ana'),
        trainerName: TRAINER_NAME,
      });
    });

    it('never hands the reply text to the e-mail', async () => {
      await reply();

      expect(JSON.stringify(emailSender.sendStudentFeedbackReplyEmail.mock.calls)).not.toContain(TEXT);
    });

    it('names the trainer, not the collaborator who wrote it', async () => {
      seedUser(world, COLLABORATOR_USER_ID, 'Bia');

      await reply({ authorUserId: COLLABORATOR_USER_ID });

      expect(emailSender.sendStudentFeedbackReplyEmail.mock.calls[0][0].trainerName).toBe(TRAINER_NAME);
    });

    it.each([
      ['without e-mail', { email: null }],
      ['with a deleted account', { deletedAt: LINKED_AT }],
    ])('stores the reply and sends nothing to a student %s', async (_scenario, change) => {
      Object.assign(studentRow(), change);

      await reply();

      expect(world.rows(REPLY_MODEL)).toHaveLength(1);
      expect(emailSender.sendStudentFeedbackReplyEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['the sender throws', () => Promise.reject(new TypeError('smtp down'))],
      ['the provider refuses it', () => Promise.resolve({ data: null, error: { name: 'validation_error' } })],
    ])('stores the reply and logs a warning when %s', async (_scenario, send) => {
      emailSender.sendStudentFeedbackReplyEmail.mockImplementation(send);
      const logger = { warn: vi.fn() };

      const result = await reply({ logger });

      expect(result.trainerReply.text).toBe(TEXT);
      expect(world.rows(REPLY_MODEL)).toHaveLength(1);
      expect(logger.warn).toHaveBeenCalledTimes(1);
    });

    it('does not fail without a logger when the e-mail fails', async () => {
      emailSender.sendStudentFeedbackReplyEmail.mockRejectedValue(new TypeError('smtp down'));

      await expect(reply()).resolves.toMatchObject({ id: request.id });
    });
  });

  describe('saveReply: two first replies at the same time', () => {
    function replyTwice() {
      return Promise.all([reply(), reply({ text: EDITED_TEXT })]);
    }

    it('answers both and keeps a single reply', async () => {
      const results = await replyTwice();

      expect(results.map((result) => result.id)).toEqual([request.id, request.id]);
      expect(world.rows(REPLY_MODEL)).toHaveLength(1);
      expect([TEXT, EDITED_TEXT]).toContain(world.rows(REPLY_MODEL)[0].text);
    });

    it('sends a single e-mail', async () => {
      await replyTwice();

      expect(emailSender.sendStudentFeedbackReplyEmail).toHaveBeenCalledTimes(1);
    });
  });

  describe('markReplySeen', () => {
    it('stores and returns the instant the student saw the reply', async () => {
      seedReply(world, request.id);

      expect(await markReplySeen(world.prisma, STUDENT_ID, request.id, NOW)).toEqual({ seenAt: NOW });
      expect(world.rows(REPLY_MODEL)[0].seenAt).toEqual(NOW);
    });

    it('keeps the first date when called again', async () => {
      seedReply(world, request.id);
      await markReplySeen(world.prisma, STUDENT_ID, request.id, NOW);

      expect(await markReplySeen(world.prisma, STUDENT_ID, request.id, LATER)).toEqual({ seenAt: NOW });
      expect(world.rows(REPLY_MODEL)[0].seenAt).toEqual(NOW);
    });

    it('answers the same stored date to two calls at the same time', async () => {
      seedReply(world, request.id);

      const [first, second] = await Promise.all([
        markReplySeen(world.prisma, STUDENT_ID, request.id, NOW),
        markReplySeen(world.prisma, STUDENT_ID, request.id, LATER),
      ]);

      expect(first).toEqual(second);
      expect(first.seenAt).toEqual(world.rows(REPLY_MODEL)[0].seenAt);
    });

    it('does not date an edit of the reply', async () => {
      seedReply(world, request.id);

      await markReplySeen(world.prisma, STUDENT_ID, request.id, NOW);

      expect(world.rows(REPLY_MODEL)[0].updatedAt).toBeNull();
    });

    it('answers 404 for a feedback without a reply', async () => {
      await expectFeedbackError(markReplySeen(world.prisma, STUDENT_ID, request.id, NOW), 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('answers 404 for an unknown feedback', async () => {
      await expectFeedbackError(markReplySeen(world.prisma, STUDENT_ID, UNKNOWN_ID, NOW), 'NOT_FOUND', HTTP_NOT_FOUND);
    });

    it('answers 404 to another student and leaves the reply unseen', async () => {
      seedReply(world, request.id);

      await expectFeedbackError(markReplySeen(world.prisma, OTHER_STUDENT_ID, request.id, NOW), 'NOT_FOUND', HTTP_NOT_FOUND);

      expect(world.rows(REPLY_MODEL)[0].seenAt).toBeNull();
    });
  });
});
