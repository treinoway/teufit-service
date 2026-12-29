import { beforeEach, describe, expect, it } from 'vitest';
import { getMyFeedbackSummary, listMyFeedbacks } from '../../src/services/student-feedback-list-service.js';
import { markReplySeen } from '../../src/services/student-feedback-reply-service.js';
import { StudentFeedbackMilestone, StudentFeedbackStatus } from '../../src/constants/student-feedback.js';
import {
  OTHER_STUDENT_ID,
  OTHER_TRAINER_ID,
  STUDENT_ID,
  TEMPLATE_NAME,
  createFeedbackWorld,
  seedAnsweredRequest,
  seedReply,
  seedRequest,
} from '../helpers/student-feedback-world.js';

const HOUR_MS = 3600000;
const DEFAULT_PAGE_SIZE = 20;
const NOW = new Date('2026-12-20T15:00:00Z');
const AVATAR_KEY = 'avatars/rafael.png';
const TRAINER_ONLY_FIELDS = ['overallIndex', 'band', 'pillars', 'pillarScores', 'readAt'];
const EMPTY_SUMMARY = Object.freeze({ answeredCount: 0, openCount: 0, unseenReplyCount: 0, latestUnseenReply: null });

// Instant the given number of days before NOW, at 09:00 America/Sao_Paulo
function daysAgo(days) {
  return new Date(Date.UTC(2026, 11, 20 - days, 12, 0, 0));
}

// Ids of the items of a page, in order
function idsOf(page) {
  return page.items.map((item) => item.id);
}

// Ids of every page of the student from the first one on, one array per page
async function readAllPages(world, limit) {
  const pages = [];
  let cursor;
  do {
    const page = await listMyFeedbacks(world.prisma, STUDENT_ID, { cursor, limit }, NOW);
    pages.push(idsOf(page));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 10);
  return pages;
}

describe('student feedback list service', () => {
  let world;

  beforeEach(() => {
    world = createFeedbackWorld();
    world.setClock(NOW);
  });

  describe('listMyFeedbacks: which feedbacks', () => {
    it('returns an empty page when the student has none', async () => {
      expect(await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW)).toEqual({ items: [], nextCursor: null });
    });

    it('lists the answered and the still open ones, most recently sent first', async () => {
      const oldest = seedAnsweredRequest(world, { sentAt: daysAgo(30) });
      const open = seedRequest(world, { sentAt: daysAgo(1), milestone: StudentFeedbackMilestone.D15 });
      const middle = seedAnsweredRequest(world, { sentAt: daysAgo(10) });

      const page = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(idsOf(page)).toEqual([open.id, middle.id, oldest.id]);
    });

    it('breaks a tie of the send date by the id, descending', async () => {
      seedAnsweredRequest(world, { id: 'tie-a', sentAt: daysAgo(5) });
      seedAnsweredRequest(world, { id: 'tie-c', sentAt: daysAgo(5) });
      seedAnsweredRequest(world, { id: 'tie-b', sentAt: daysAgo(5) });

      const page = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(idsOf(page)).toEqual(['tie-c', 'tie-b', 'tie-a']);
    });

    it.each([
      ['already marked expired', { status: StudentFeedbackStatus.EXPIRED, sentAt: daysAgo(10) }],
      ['pending past its window', { status: StudentFeedbackStatus.PENDING, sentAt: daysAgo(10) }],
      ['pending whose window ends right now', { status: StudentFeedbackStatus.PENDING, sentAt: daysAgo(1), expiresAt: NOW }],
    ])('leaves out a feedback %s', async (_scenario, request) => {
      seedRequest(world, request);

      expect(idsOf(await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW))).toEqual([]);
    });

    it('never lists the feedbacks of another student', async () => {
      const own = seedAnsweredRequest(world, { sentAt: daysAgo(3) });
      seedAnsweredRequest(world, { sentAt: daysAgo(2), studentId: OTHER_STUDENT_ID });
      seedRequest(world, { sentAt: daysAgo(1), studentId: OTHER_STUDENT_ID });

      expect(idsOf(await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW))).toEqual([own.id]);
    });

    it('lists the feedbacks of every trainer of the student, each with its trainer', async () => {
      seedAnsweredRequest(world, { sentAt: daysAgo(2) });
      seedAnsweredRequest(world, { sentAt: daysAgo(1), trainerId: OTHER_TRAINER_ID });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items.map((item) => item.trainer.name)).toEqual(['Paula Silva', 'Rafael Silva']);
    });
  });

  describe('listMyFeedbacks: item', () => {
    it('describes an open feedback', async () => {
      world.rows('user').find((user) => user.id === 'trainer-1-user').avatarUrl = AVATAR_KEY;
      const open = seedRequest(world, { sentAt: daysAgo(1), milestone: StudentFeedbackMilestone.D15 });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items[0]).toMatchObject({
        id: open.id,
        milestone: StudentFeedbackMilestone.D15,
        title: TEMPLATE_NAME,
        status: StudentFeedbackStatus.PENDING,
        trainer: { name: 'Rafael Silva', avatarUrl: AVATAR_KEY },
        questionCount: 6,
        estimatedMinutes: 2,
        sentAt: open.sentAt,
        expiresAt: open.expiresAt,
        daysLeft: 2,
        submittedAt: null,
        repliedAt: null,
        hasUnseenReply: false,
      });
    });

    it('counts the meal plan question only when the student had a plan', async () => {
      seedRequest(world, { sentAt: daysAgo(1), hasMealPlan: true });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items[0].questionCount).toBe(7);
    });

    it('describes an answered feedback without a reply', async () => {
      const answered = seedAnsweredRequest(world, { sentAt: daysAgo(10) });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items[0]).toMatchObject({
        id: answered.id,
        status: StudentFeedbackStatus.ANSWERED,
        daysLeft: 0,
        submittedAt: answered.submittedAt,
        repliedAt: null,
        hasUnseenReply: false,
      });
    });

    it('flags a reply the student did not see, with its date', async () => {
      const answered = seedAnsweredRequest(world, { sentAt: daysAgo(10) });
      seedReply(world, answered.id, { createdAt: daysAgo(8) });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items[0]).toMatchObject({ repliedAt: daysAgo(8), hasUnseenReply: true });
    });

    it('keeps the date and drops the flag once the reply was seen', async () => {
      const answered = seedAnsweredRequest(world, { sentAt: daysAgo(10) });
      seedReply(world, answered.id, { createdAt: daysAgo(8), seenAt: daysAgo(7) });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items[0]).toMatchObject({ repliedAt: daysAgo(8), hasUnseenReply: false });
    });

    it.each(TRAINER_ONLY_FIELDS)('never carries %s', async (field) => {
      seedAnsweredRequest(world, { sentAt: daysAgo(10) });

      const { items } = await listMyFeedbacks(world.prisma, STUDENT_ID, {}, NOW);

      expect(items).toHaveLength(1);
      expect(items[0]).not.toHaveProperty(field);
    });
  });

  describe('listMyFeedbacks: pages', () => {
    it('walks every feedback once, in order, and ends with a null cursor', async () => {
      for (const id of ['f1', 'f2', 'f3', 'f4', 'f5']) seedAnsweredRequest(world, { id, sentAt: daysAgo(10 - Number(id[1])) });

      expect(await readAllPages(world, 2)).toEqual([['f5', 'f4'], ['f3', 'f2'], ['f1']]);
    });

    it('walks the feedbacks sent at the same instant without repeating or skipping any', async () => {
      for (const id of ['f1', 'f2', 'f3']) seedAnsweredRequest(world, { id, sentAt: daysAgo(5) });

      expect(await readAllPages(world, 1)).toEqual([['f3'], ['f2'], ['f1']]);
    });

    it('has no next page when the last one is exactly full', async () => {
      for (const id of ['f1', 'f2']) seedAnsweredRequest(world, { id, sentAt: daysAgo(5) });

      const page = await listMyFeedbacks(world.prisma, STUDENT_ID, { limit: 2 }, NOW);

      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toBeNull();
    });

    it('gives the id of a feedback of the page as the cursor', async () => {
      for (const id of ['f1', 'f2', 'f3']) seedAnsweredRequest(world, { id, sentAt: daysAgo(5) });

      const page = await listMyFeedbacks(world.prisma, STUDENT_ID, { limit: 2 }, NOW);

      expect(page.nextCursor).toBe('f2');
    });

    it('returns 20 items when no limit is given', async () => {
      for (let index = 0; index <= DEFAULT_PAGE_SIZE; index += 1) seedAnsweredRequest(world, { sentAt: new Date(daysAgo(10).getTime() + index * HOUR_MS) });

      const page = await listMyFeedbacks(world.prisma, STUDENT_ID, undefined, NOW);

      expect(page.items).toHaveLength(DEFAULT_PAGE_SIZE);
      expect(page.nextCursor).not.toBeNull();
    });

    it('skips no feedback when the one of the cursor expired between two pages', async () => {
      seedAnsweredRequest(world, { id: 'f1', sentAt: daysAgo(9) });
      seedAnsweredRequest(world, { id: 'f2', sentAt: daysAgo(8) });
      const open = seedRequest(world, { id: 'f3', sentAt: daysAgo(1) });
      const { nextCursor } = await listMyFeedbacks(world.prisma, STUDENT_ID, { limit: 1 }, NOW);
      const afterWindow = new Date(open.expiresAt.getTime() + HOUR_MS);

      const next = await listMyFeedbacks(world.prisma, STUDENT_ID, { cursor: nextCursor, limit: 5 }, afterWindow);

      expect(idsOf(next)).toEqual(['f2', 'f1']);
    });
  });

  describe('getMyFeedbackSummary', () => {
    it('is all zeros for a student without feedbacks', async () => {
      expect(await getMyFeedbackSummary(world.prisma, STUDENT_ID, NOW)).toEqual(EMPTY_SUMMARY);
    });

    it('counts the answered and the open feedbacks, never the expired ones', async () => {
      seedAnsweredRequest(world, { sentAt: daysAgo(30) });
      seedAnsweredRequest(world, { sentAt: daysAgo(20) });
      seedRequest(world, { sentAt: daysAgo(1) });
      seedRequest(world, { sentAt: daysAgo(12) });
      seedRequest(world, { sentAt: daysAgo(15), status: StudentFeedbackStatus.EXPIRED });

      expect(await getMyFeedbackSummary(world.prisma, STUDENT_ID, NOW)).toEqual({ ...EMPTY_SUMMARY, answeredCount: 2, openCount: 1 });
    });

    it('counts the unseen replies and points to the most recent one, whatever the order of the feedbacks', async () => {
      const older = seedAnsweredRequest(world, { sentAt: daysAgo(30), milestone: StudentFeedbackMilestone.D7 });
      const newer = seedAnsweredRequest(world, { sentAt: daysAgo(10), milestone: StudentFeedbackMilestone.D30 });
      seedReply(world, newer.id, { createdAt: daysAgo(8) });
      seedReply(world, older.id, { createdAt: daysAgo(2) });

      const summary = await getMyFeedbackSummary(world.prisma, STUDENT_ID, NOW);

      expect(summary.unseenReplyCount).toBe(2);
      expect(summary.latestUnseenReply).toEqual({
        feedbackId: older.id,
        milestone: StudentFeedbackMilestone.D7,
        submittedAt: older.submittedAt,
        repliedAt: daysAgo(2),
      });
    });

    it('drops a reply once the student saw it', async () => {
      const answered = seedAnsweredRequest(world, { sentAt: daysAgo(10) });
      seedReply(world, answered.id, { createdAt: daysAgo(8) });

      await markReplySeen(world.prisma, STUDENT_ID, answered.id, NOW);

      expect(await getMyFeedbackSummary(world.prisma, STUDENT_ID, NOW)).toEqual({ ...EMPTY_SUMMARY, answeredCount: 1 });
    });

    it('ignores the feedbacks and replies of another student', async () => {
      const other = seedAnsweredRequest(world, { sentAt: daysAgo(10), studentId: OTHER_STUDENT_ID });
      seedReply(world, other.id);
      seedRequest(world, { sentAt: daysAgo(1), studentId: OTHER_STUDENT_ID });

      expect(await getMyFeedbackSummary(world.prisma, STUDENT_ID, NOW)).toEqual(EMPTY_SUMMARY);
    });
  });
});
