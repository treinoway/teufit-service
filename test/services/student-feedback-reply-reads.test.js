import { beforeEach, describe, expect, it } from 'vitest';
import { getFeedback } from '../../src/services/student-feedback-student-service.js';
import { getStudentHistory, listInbox } from '../../src/services/student-feedback-trainer-service.js';
import {
  STUDENT_ID,
  TRAINER_ID,
  createFeedbackWorld,
  seedAnsweredRequest,
  seedLink,
  seedReply,
  seedRequest,
} from '../helpers/student-feedback-world.js';

const NOW = new Date('2026-12-20T15:00:00Z');
const LINKED_AT = new Date('2026-11-01T15:00:00Z');
const ANSWERED_SENT_AT = new Date('2026-12-08T12:00:00Z');
const OPEN_SENT_AT = new Date('2026-12-19T12:00:00Z');
const REPLIED_AT = new Date('2026-12-10T12:00:00Z');
const EDITED_AT = new Date('2026-12-11T12:00:00Z');
const SEEN_AT = new Date('2026-12-12T12:00:00Z');
const TEXT = 'Vamos ajustar o descanso entre as séries';

describe('trainer reply in the existing reads', () => {
  let world;
  let answered;
  let open;

  beforeEach(() => {
    world = createFeedbackWorld();
    seedLink(world, { createdAt: LINKED_AT });
    answered = seedAnsweredRequest(world, { sentAt: ANSWERED_SENT_AT });
    open = seedRequest(world, { sentAt: OPEN_SENT_AT });
  });

  describe('getFeedback (student)', () => {
    it('returns the reply with its dates and nothing about its author or the seen date', async () => {
      seedReply(world, answered.id, { text: TEXT, createdAt: REPLIED_AT, updatedAt: EDITED_AT, seenAt: SEEN_AT });

      const feedback = await getFeedback(world.prisma, STUDENT_ID, answered.id, NOW);

      expect(feedback.trainerReply).toEqual({ text: TEXT, createdAt: REPLIED_AT, updatedAt: EDITED_AT });
    });

    it('returns a null edit date for a reply never edited', async () => {
      seedReply(world, answered.id, { createdAt: REPLIED_AT });

      expect((await getFeedback(world.prisma, STUDENT_ID, answered.id, NOW)).trainerReply.updatedAt).toBeNull();
    });

    it('returns the submit date and a null reply for an answered feedback without one', async () => {
      const feedback = await getFeedback(world.prisma, STUDENT_ID, answered.id, NOW);

      expect(feedback.submittedAt).toEqual(answered.submittedAt);
      expect(feedback.trainerReply).toBeNull();
    });

    it('returns a null submit date and a null reply for an open feedback', async () => {
      const feedback = await getFeedback(world.prisma, STUDENT_ID, open.id, NOW);

      expect(feedback.submittedAt).toBeNull();
      expect(feedback.trainerReply).toBeNull();
    });

    it('does not mark the reply as seen by itself', async () => {
      const reply = seedReply(world, answered.id);

      const feedback = await getFeedback(world.prisma, STUDENT_ID, answered.id, NOW);

      expect(feedback.trainerReply).not.toBeNull();
      expect(reply.seenAt).toBeNull();
    });
  });

  describe('getStudentHistory (trainer)', () => {
    it('returns the reply of each feedback with the date the student saw it, null for the ones without', async () => {
      seedReply(world, answered.id, { text: TEXT, createdAt: REPLIED_AT, updatedAt: EDITED_AT, seenAt: SEEN_AT });

      const { feedbacks } = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbacks.map((feedback) => [feedback.id, feedback.trainerReply])).toEqual([
        [answered.id, { text: TEXT, createdAt: REPLIED_AT, updatedAt: EDITED_AT, seenAt: SEEN_AT }],
        [open.id, null],
      ]);
    });

    it('returns null dates for a reply neither edited nor seen', async () => {
      seedReply(world, answered.id, { createdAt: REPLIED_AT });

      const { feedbacks } = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbacks[0].trainerReply).toMatchObject({ updatedAt: null, seenAt: null });
    });
  });

  describe('listInbox (trainer)', () => {
    it('returns when each feedback was replied, null for the ones without a reply', async () => {
      seedReply(world, answered.id, { createdAt: REPLIED_AT });

      const { items } = await listInbox(world.prisma, TRAINER_ID, {}, NOW);

      expect(items.map((item) => [item.id, item.repliedAt])).toEqual([
        [open.id, null],
        [answered.id, REPLIED_AT],
      ]);
    });
  });
});
