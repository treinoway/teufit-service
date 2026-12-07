import { beforeEach, describe, expect, it } from 'vitest';
import { getFeedback, getPendingFeedback, submitFeedback } from '../../src/services/student-feedback-student-service.js';
import { getStudentHistory } from '../../src/services/student-feedback-trainer-service.js';
import { StudentFeedbackStatus } from '../../src/constants/student-feedback.js';
import { QuestionId } from '../helpers/student-feedback-world.js';
import {
  OTHER_STUDENT_ID,
  OTHER_TRAINER_ID,
  POSES_IN_CAPTURE_ORDER,
  Pose,
  STUDENT_ID,
  Source,
  TRAINER_ID,
  createPhotoWorld,
  photoKey,
  photosOf,
  seedAnsweredPhotoRequest,
  seedConfig,
  seedLink,
  seedPhoto,
  seedPhotoRequest,
} from '../helpers/student-feedback-photo-world.js';

const HTTP_NOT_FOUND = 404;
const STUDENT_NOT_FOUND_MESSAGE_CODE = 'student.notFound';
// Sunday 2026-10-04 12:00 in Sao Paulo (UTC-3)
const LINKED_AT = new Date('2026-10-04T15:00:00Z');
const D7_SENT_AT = new Date('2026-10-11T12:00:00Z');
const D15_SENT_AT = new Date('2026-10-19T12:00:00Z');
const D21_SENT_AT = new Date('2026-10-25T12:00:00Z');
const SENT_AT = new Date('2026-11-03T12:00:00Z');
const NOW = new Date('2026-11-03T18:00:00Z');
const TAKEN_AT = new Date('2026-11-03T13:15:00Z');
const TAKEN_LATER = new Date('2026-11-03T13:20:00Z');
const REQUIRED_ANSWERS = Object.freeze([
  { questionId: QuestionId.TRAINING, score: 8 },
  { questionId: QuestionId.SLEEP, score: 4 },
  { questionId: QuestionId.ROUTINE, score: 3 },
  { questionId: QuestionId.EVOLUTION, score: 9 },
]);

// The photo as the services return it for a stored row: pose, storage key, source and the instant it was attached
function toPhoto(row) {
  return { pose: row.pose, fileKey: row.fileKey, source: row.source, takenAt: row.createdAt };
}

// Poses of a list of photos, in the order returned
function posesOf(photos) {
  return photos.map((photo) => photo.pose);
}

// The feedback of the history with the given id
function feedbackOf(history, requestId) {
  return history.feedbacks.find((feedback) => feedback.id === requestId);
}

describe('student feedback photos in the reads', () => {
  let world;

  beforeEach(() => {
    world = createPhotoWorld();
    seedConfig(world, { photosEnabled: true });
    seedLink(world, { createdAt: LINKED_AT });
  });

  describe('getPendingFeedback', () => {
    it('tells the app that the pending request asks for photos', async () => {
      seedPhotoRequest(world, { sentAt: SENT_AT });

      const { feedback } = await getPendingFeedback(world.prisma, STUDENT_ID, NOW);

      expect(feedback.requestsPhotos).toBe(true);
    });

    it('tells the app that the pending request does not ask for photos', async () => {
      seedPhotoRequest(world, { sentAt: SENT_AT, requestsPhotos: false });

      const { feedback } = await getPendingFeedback(world.prisma, STUDENT_ID, NOW);

      expect(feedback.requestsPhotos).toBe(false);
    });
  });

  describe('getFeedback', () => {
    describe('requestsPhotos', () => {
      it('is true for a request that asked for photos', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.requestsPhotos).toBe(true);
      });

      it('is false for a request that did not ask for photos, with empty photo lists', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT, requestsPhotos: false });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback).toMatchObject({ requestsPhotos: false, photos: [], previousPhotos: [] });
      });

      it('keeps the value of the request when the trainer turned the photos off afterwards', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });
        world.rows('studentFeedbackConfig')[0].photosEnabled = false;

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.requestsPhotos).toBe(true);
      });
    });

    describe('photos', () => {
      it('is empty while nothing was attached', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.photos).toEqual([]);
      });

      it('lists each attached photo with its pose, key, source and the instant it was attached', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });
        const front = seedPhoto(world, request, Pose.FRONT, { createdAt: TAKEN_AT });
        const free = seedPhoto(world, request, Pose.FREE, { createdAt: TAKEN_LATER, source: Source.GALLERY });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.photos).toEqual([toPhoto(front), toPhoto(free)]);
        expect(feedback.photos[1]).toMatchObject({ source: Source.GALLERY, takenAt: TAKEN_LATER });
      });

      it('lists the photos in capture order whatever the order they were attached in', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });
        [...POSES_IN_CAPTURE_ORDER].reverse().forEach((pose, index) => seedPhoto(world, request, pose, { createdAt: new Date(TAKEN_AT.getTime() + index * 60000) }));

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(posesOf(feedback.photos)).toEqual(POSES_IN_CAPTURE_ORDER);
      });

      it('never lists the photos of another request', async () => {
        const earlier = seedPhotoRequest(world, { sentAt: D7_SENT_AT, status: StudentFeedbackStatus.EXPIRED });
        seedPhoto(world, earlier, Pose.FRONT);
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.photos).toEqual([]);
      });

      it('still lists the photos once the request was answered', async () => {
        const request = seedAnsweredPhotoRequest(world, { sentAt: SENT_AT });
        const front = seedPhoto(world, request, Pose.FRONT, { createdAt: TAKEN_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.photos).toEqual([toPhoto(front)]);
      });
    });

    describe('previousPhotos', () => {
      it('is empty on the first request of the student', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([]);
      });

      it('lists the photos of the most recent answered request of the trainer', async () => {
        const answered = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT });
        const left = seedPhoto(world, answered, Pose.LEFT, { createdAt: TAKEN_AT });
        const front = seedPhoto(world, answered, Pose.FRONT, { createdAt: TAKEN_LATER, source: Source.GALLERY });
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([toPhoto(left), toPhoto(front)]);
      });

      it('takes each pose from the most recent answered request that has it', async () => {
        const oldest = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
        seedPhoto(world, oldest, Pose.FRONT);
        const oldestBack = seedPhoto(world, oldest, Pose.BACK);
        const middle = seedAnsweredPhotoRequest(world, { sentAt: D15_SENT_AT, milestone: 'D15' });
        seedPhoto(world, middle, Pose.FRONT);
        const middleLeft = seedPhoto(world, middle, Pose.LEFT);
        const newest = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT, milestone: 'D21' });
        const newestFront = seedPhoto(world, newest, Pose.FRONT);
        const request = seedPhotoRequest(world, { sentAt: SENT_AT, milestone: 'D30' });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([toPhoto(middleLeft), toPhoto(newestFront), toPhoto(oldestBack)]);
      });

      it('lists at most one photo per pose, in capture order', async () => {
        const oldest = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
        const newest = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT, milestone: 'D21' });
        for (const pose of [...POSES_IN_CAPTURE_ORDER].reverse()) {
          seedPhoto(world, oldest, pose);
          seedPhoto(world, newest, pose);
        }
        const request = seedPhotoRequest(world, { sentAt: SENT_AT, milestone: 'D30' });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(posesOf(feedback.previousPhotos)).toEqual(POSES_IN_CAPTURE_ORDER);
        expect(feedback.previousPhotos.map((photo) => photo.fileKey)).toEqual(POSES_IN_CAPTURE_ORDER.map((pose) => photoKey(newest.id, `seeded-${pose}`)));
      });

      it('ignores the photos of requests that were never submitted', async () => {
        const expired = seedPhotoRequest(world, { sentAt: D15_SENT_AT, status: StudentFeedbackStatus.EXPIRED });
        seedPhoto(world, expired, Pose.FRONT);
        const abandoned = seedPhotoRequest(world, { sentAt: D21_SENT_AT, milestone: 'D21' });
        seedPhoto(world, abandoned, Pose.LEFT);
        const request = seedPhotoRequest(world, { sentAt: SENT_AT, milestone: 'D30' });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([]);
      });

      it('ignores the answered requests of another trainer', async () => {
        const fromOtherTrainer = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT, trainerId: OTHER_TRAINER_ID });
        seedPhoto(world, fromOtherTrainer, Pose.FRONT);
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([]);
      });

      it('ignores the answered requests of another student of the trainer', async () => {
        const ofOtherStudent = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT, studentId: OTHER_STUDENT_ID });
        seedPhoto(world, ofOtherStudent, Pose.FRONT);
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([]);
      });

      it('does not repeat the photos of the request being read', async () => {
        const request = seedPhotoRequest(world, { sentAt: SENT_AT });
        seedPhoto(world, request, Pose.FRONT);

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([]);
      });

      it('keeps the photos of an answered request out of its own previous photos', async () => {
        const earlier = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT });
        const earlierFront = seedPhoto(world, earlier, Pose.FRONT);
        const request = seedAnsweredPhotoRequest(world, { sentAt: SENT_AT, milestone: 'D30' });
        seedPhoto(world, request, Pose.FRONT);

        const feedback = await getFeedback(world.prisma, STUDENT_ID, request.id, NOW);

        expect(feedback.previousPhotos).toEqual([toPhoto(earlierFront)]);
      });
    });
  });

  describe('getStudentHistory', () => {
    it('lists the photos of an answered feedback with pose, key, source and the instant they were attached', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      const left = seedPhoto(world, answered, Pose.LEFT, { createdAt: TAKEN_AT });
      const back = seedPhoto(world, answered, Pose.BACK, { createdAt: TAKEN_LATER, source: Source.GALLERY });

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbackOf(history, answered.id).photos).toEqual([toPhoto(left), toPhoto(back)]);
    });

    it('lists the photos of each feedback in capture order', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      [...POSES_IN_CAPTURE_ORDER].reverse().forEach((pose) => seedPhoto(world, answered, pose));

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(posesOf(feedbackOf(history, answered.id).photos)).toEqual(POSES_IN_CAPTURE_ORDER);
    });

    it('gives an answered feedback without photos an empty list', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbackOf(history, answered.id).photos).toEqual([]);
    });

    it('gives a feedback sent before the photos existed an empty list', async () => {
      const legacy = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      delete legacy.requestsPhotos;

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbackOf(history, legacy.id).photos).toEqual([]);
    });

    it('keeps the photos of each feedback apart', async () => {
      const first = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      const firstFront = seedPhoto(world, first, Pose.FRONT);
      const second = seedAnsweredPhotoRequest(world, { sentAt: D15_SENT_AT, milestone: 'D15' });
      const secondFront = seedPhoto(world, second, Pose.FRONT);
      const third = seedAnsweredPhotoRequest(world, { sentAt: D21_SENT_AT, milestone: 'D21' });

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(history.feedbacks.map((feedback) => feedback.photos)).toEqual([[toPhoto(firstFront)], [toPhoto(secondFront)], []]);
      expect(feedbackOf(history, third.id).photos).toEqual([]);
    });

    it('hides the photos of a feedback the student has not submitted yet', async () => {
      const pending = seedPhotoRequest(world, { sentAt: SENT_AT });
      seedPhoto(world, pending, Pose.FRONT);

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbackOf(history, pending.id).photos).toEqual([]);
    });

    it('hides the photos of a feedback that expired without a submit', async () => {
      const expired = seedPhotoRequest(world, { sentAt: D7_SENT_AT, status: StudentFeedbackStatus.EXPIRED });
      seedPhoto(world, expired, Pose.FRONT);

      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(feedbackOf(history, expired.id).photos).toEqual([]);
    });

    it('answers 404 student.notFound, without any photo, to a trainer that is not linked to the student', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      seedPhoto(world, answered, Pose.FRONT);

      const attempt = getStudentHistory(world.prisma, OTHER_TRAINER_ID, STUDENT_ID, NOW);

      await expect(attempt).rejects.toMatchObject({ httpStatus: HTTP_NOT_FOUND, messageCode: STUDENT_NOT_FOUND_MESSAGE_CODE });
    });

    it('answers 404 to the trainer once the link is gone, even though the photos are still stored', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      seedPhoto(world, answered, Pose.FRONT);
      world.rows('trainerStudent').splice(0);

      const attempt = getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      await expect(attempt).rejects.toMatchObject({ httpStatus: HTTP_NOT_FOUND, messageCode: STUDENT_NOT_FOUND_MESSAGE_CODE });
      expect(photosOf(world, answered.id)).toHaveLength(1);
    });

    it('never shows another trainer of the same student the photos sent to this trainer', async () => {
      const answered = seedAnsweredPhotoRequest(world, { sentAt: D7_SENT_AT });
      seedPhoto(world, answered, Pose.FRONT);
      seedLink(world, { trainerId: OTHER_TRAINER_ID, createdAt: LINKED_AT });
      const ownAnswered = seedAnsweredPhotoRequest(world, { sentAt: D15_SENT_AT, trainerId: OTHER_TRAINER_ID });

      const history = await getStudentHistory(world.prisma, OTHER_TRAINER_ID, STUDENT_ID, NOW);

      expect(history.feedbacks.map((feedback) => feedback.id)).toEqual([ownAnswered.id]);
      expect(history.feedbacks[0].photos).toEqual([]);
    });
  });

  describe('submitFeedback', () => {
    it('accepts a submit with answers only on a request that asked for photos', async () => {
      const request = seedPhotoRequest(world, { sentAt: SENT_AT });

      await expect(submitFeedback(world.prisma, STUDENT_ID, request.id, { answers: REQUIRED_ANSWERS }, NOW)).resolves.toHaveProperty('nextFeedbackAt');
      expect(request.status).toBe(StudentFeedbackStatus.ANSWERED);
    });

    it('accepts a submit with only some of the poses attached', async () => {
      const request = seedPhotoRequest(world, { sentAt: SENT_AT });
      seedPhoto(world, request, Pose.FRONT);

      await submitFeedback(world.prisma, STUDENT_ID, request.id, { answers: REQUIRED_ANSWERS }, NOW);

      expect(request.status).toBe(StudentFeedbackStatus.ANSWERED);
    });

    it('keeps the attached photos and shows them to the trainer after the submit', async () => {
      const request = seedPhotoRequest(world, { sentAt: SENT_AT });
      const front = seedPhoto(world, request, Pose.FRONT, { createdAt: TAKEN_AT });

      await submitFeedback(world.prisma, STUDENT_ID, request.id, { answers: REQUIRED_ANSWERS }, NOW);
      const history = await getStudentHistory(world.prisma, TRAINER_ID, STUDENT_ID, NOW);

      expect(photosOf(world, request.id)).toHaveLength(1);
      expect(feedbackOf(history, request.id).photos).toEqual([toPhoto(front)]);
    });
  });
});
