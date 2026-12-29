/**
 * Trainer's reply to an answered student feedback: create or edit it, and the student's seen mark.
 */

import { REPLY_MAX_LENGTH, StudentFeedbackStatus } from '../constants/student-feedback.js';
import { ValidationAppError } from '../errors/app-error.js';
import { lockStudentFeedbackRequestForUpdate } from '../helpers/row-locks.js';
import { PERSON_NAME_SELECT, fullNameOf, notAnsweredError, notFoundError, sendEmailSafely, toTrainerReply } from './student-feedback-shared.js';

const REPLY_TEXT_FIELD = 'text';
const REPLIED_REQUEST_SELECT = Object.freeze({
  id: true,
  studentId: true,
  status: true,
  readAt: true,
  reply: { select: { id: true } },
  student: { select: { email: true, firstName: true, deletedAt: true } },
  trainer: { select: { user: { select: PERSON_NAME_SELECT } } },
});

const NUL_CHARACTER = '\u0000';
// Any character but the control, format (zero-width ones included) and separator ones
const VISIBLE_CHARACTER = /[^\p{Cc}\p{Cf}\p{Z}]/u;

// 400 validation error of the reply text for the broken rule
function invalidTextError(rule, message) {
  return new ValidationAppError({ message, details: [{ field: REPLY_TEXT_FIELD, validations: [rule], messageCode: `validation.${REPLY_TEXT_FIELD}.${rule}`, message }] });
}

// Whether the text has a character that shows and no NUL, which PostgreSQL cannot store
function isReadableText(text) {
  return VISIBLE_CHARACTER.test(text) && !text.includes(NUL_CHARACTER);
}

// Trimmed reply text; 400 when it is not readable or is above the maximum
function normalizeReplyText(text) {
  const trimmed = text.trim();
  if (!isReadableText(trimmed)) throw invalidTextError('minLength', 'The reply text is required.');
  if (trimmed.length > REPLY_MAX_LENGTH) throw invalidTextError('maxLength', `The reply must be at most ${REPLY_MAX_LENGTH} characters long.`);
  return trimmed;
}

// Answered request of the trainer whose student is still linked; 404 when it is not theirs, 409 when it has no answers
async function requireAnsweredRequest(tx, trainerId, requestId) {
  const request = await tx.studentFeedbackRequest.findFirst({ where: { id: requestId, trainerId }, select: REPLIED_REQUEST_SELECT });
  if (!request) throw notFoundError();
  const link = await tx.trainerStudent.findFirst({ where: { trainerId, studentId: request.studentId }, select: { id: true } });
  if (!link) throw notFoundError();
  if (request.status !== StudentFeedbackStatus.ANSWERED) throw notAnsweredError();
  return request;
}

// Creates the reply of the request, or replaces the text and the author of the one it has
function writeReply(tx, request, { authorUserId, text }, now) {
  if (request.reply) return tx.studentFeedbackReply.update({ where: { requestId: request.id }, data: { text, authorUserId, updatedAt: now } });
  return tx.studentFeedbackReply.create({ data: { requestId: request.id, text, authorUserId, createdAt: now } });
}

// Stores the reply and the first read date under the row lock of the request, so of two first replies only one is the first
function storeReply(prisma, { trainerId, requestId, authorUserId, text }, now) {
  return prisma.$transaction(async (tx) => {
    await lockStudentFeedbackRequestForUpdate(tx, requestId);
    const request = await requireAnsweredRequest(tx, trainerId, requestId);
    const reply = await writeReply(tx, request, { authorUserId, text }, now);
    if (!request.readAt) await tx.studentFeedbackRequest.update({ where: { id: request.id }, data: { readAt: now } });
    return { request, reply, readAt: request.readAt ?? now };
  });
}

// Tells the student about the first reply, without its text; a student without e-mail or a failing provider never fails the reply
async function announceReply(emailSender, { student, trainer }, logger) {
  if (!student.email || student.deletedAt) return;
  const payload = { to: student.email, studentName: student.firstName, trainerName: fullNameOf(trainer.user) };
  await sendEmailSafely((data) => emailSender.sendStudentFeedbackReplyEmail(data), payload, logger);
}

/**
 * Creates or replaces the trainer's reply to an answered feedback and marks the feedback as read; only the first reply e-mails the student, after it is stored.
 *
 * @param {object} prisma
 * @param {{ sendStudentFeedbackReplyEmail: Function }} emailSender
 * @param {{ trainerId: string, requestId: string, authorUserId: string, text: string }} input - trainerId: Trainer.id; authorUserId: User.id of the person writing, a collaborator included
 * @param {Date} [now]
 * @param {object|null} [logger] - receives the e-mail failures
 * @returns {Promise<{ id: string, readAt: Date, trainerReply: { text: string, createdAt: Date, updatedAt: Date|null, seenAt: Date|null } }>}
 */
export async function saveReply(prisma, emailSender, { trainerId, requestId, authorUserId, text }, now = new Date(), logger = null) {
  const input = { trainerId, requestId, authorUserId, text: normalizeReplyText(text) };
  const { request, reply, readAt } = await storeReply(prisma, input, now);
  if (!request.reply) await announceReply(emailSender, request, logger);
  return { id: request.id, readAt, trainerReply: toTrainerReply(reply) };
}

/**
 * Marks the reply to a feedback of the student as seen, keeping the first date.
 *
 * @param {object} prisma
 * @param {string} studentId - User.id
 * @param {string} requestId - 404 when it is not of the student or has no reply
 * @param {Date} [now]
 * @returns {Promise<{ seenAt: Date }>}
 */
export async function markReplySeen(prisma, studentId, requestId, now = new Date()) {
  const ownReply = { requestId, request: { studentId } };
  // why: the seenAt: null guard makes concurrent calls keep the first date.
  await prisma.studentFeedbackReply.updateMany({ where: { ...ownReply, seenAt: null }, data: { seenAt: now } });
  const reply = await prisma.studentFeedbackReply.findFirst({ where: ownReply, select: { seenAt: true } });
  if (!reply) throw notFoundError();
  return { seenAt: reply.seenAt };
}
