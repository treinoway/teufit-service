/**
 * Student's own feedbacks: the paginated list and the summary of the home and the side menu.
 */

import { MY_FEEDBACKS_DEFAULT_LIMIT, StudentFeedbackStatus } from '../constants/student-feedback.js';
import { PERSON_NAME_SELECT, toStudentHeader } from './student-feedback-shared.js';

const EMPTY_PAGE = Object.freeze({ items: [], nextCursor: null });
const LIST_SELECT = Object.freeze({
  id: true,
  milestone: true,
  status: true,
  hasMealPlan: true,
  sentAt: true,
  expiresAt: true,
  submittedAt: true,
  template: { select: { name: true, questions: { select: { order: true, condition: true } } } },
  trainer: { select: { user: { select: { ...PERSON_NAME_SELECT, avatarUrl: true } } } },
  reply: { select: { createdAt: true, seenAt: true } },
});

// Where clause of the answered requests of the student
function answeredWhere(studentId) {
  return { studentId, status: StudentFeedbackStatus.ANSWERED };
}

// Where clause of the requests the student can still answer
function openWhere(studentId, now) {
  return { studentId, status: StudentFeedbackStatus.PENDING, expiresAt: { gt: now } };
}

// Where clause of the requests that come after the given one in the list order (sentAt desc, id desc)
function afterWhere({ id, sentAt }) {
  return { OR: [{ sentAt: { lt: sentAt } }, { sentAt, id: { lt: id } }] };
}

// List item of a request, without the trainer-only index, band and scores
function toListItem(request, now) {
  return {
    ...toStudentHeader(request, now),
    status: request.status,
    sentAt: request.sentAt,
    submittedAt: request.submittedAt ?? null,
    repliedAt: request.reply?.createdAt ?? null,
    hasUnseenReply: Boolean(request.reply && !request.reply.seenAt),
  };
}

// Most recent reply the student did not see, as the summary shows it, or null
async function findLatestUnseenReply(prisma, unseenWhere) {
  const reply = await prisma.studentFeedbackReply.findFirst({
    where: unseenWhere,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { requestId: true, createdAt: true, request: { select: { milestone: true, submittedAt: true } } },
  });
  if (!reply) return null;
  return { feedbackId: reply.requestId, milestone: reply.request.milestone, submittedAt: reply.request.submittedAt, repliedAt: reply.createdAt };
}

/**
 * One page of the student's answered and still open feedbacks, of every trainer, most recently sent first.
 *
 * @param {object} prisma
 * @param {string} studentId - User.id
 * @param {{ cursor?: string, limit?: number }} [page] - cursor: id of the last feedback of the previous page; an unknown one, or one of another student, gives an empty page
 * @param {Date} [now]
 * @returns {Promise<{ items: object[], nextCursor: string|null }>}
 */
export async function listMyFeedbacks(prisma, studentId, { cursor, limit = MY_FEEDBACKS_DEFAULT_LIMIT } = {}, now = new Date()) {
  // why: the position is read from the cursor row whatever its status, so a feedback that expired between two pages still marks the place.
  const last = cursor ? await prisma.studentFeedbackRequest.findFirst({ where: { id: cursor, studentId }, select: { id: true, sentAt: true } }) : null;
  if (cursor && !last) return EMPTY_PAGE;
  const requests = await prisma.studentFeedbackRequest.findMany({
    where: { AND: [{ OR: [answeredWhere(studentId), openWhere(studentId, now)] }, last ? afterWhere(last) : {}] },
    orderBy: [{ sentAt: 'desc' }, { id: 'desc' }],
    take: limit + 1,
    select: LIST_SELECT,
  });
  const page = requests.slice(0, limit);
  return { items: page.map((request) => toListItem(request, now)), nextCursor: requests.length > limit ? page.at(-1).id : null };
}

/**
 * Counts of the student's answered and open feedbacks and of the replies not seen yet, with the most recent of those replies.
 *
 * @param {object} prisma
 * @param {string} studentId - User.id
 * @param {Date} [now]
 * @returns {Promise<{ answeredCount: number, openCount: number, unseenReplyCount: number, latestUnseenReply: { feedbackId: string, milestone: string, submittedAt: Date, repliedAt: Date }|null }>}
 */
export async function getMyFeedbackSummary(prisma, studentId, now = new Date()) {
  const unseenWhere = { seenAt: null, request: { studentId } };
  const [answeredCount, openCount, unseenReplyCount, latestUnseenReply] = await Promise.all([
    prisma.studentFeedbackRequest.count({ where: answeredWhere(studentId) }),
    prisma.studentFeedbackRequest.count({ where: openWhere(studentId, now) }),
    prisma.studentFeedbackReply.count({ where: unseenWhere }),
    findLatestUnseenReply(prisma, unseenWhere),
  ]);
  return { answeredCount, openCount, unseenReplyCount, latestUnseenReply };
}
