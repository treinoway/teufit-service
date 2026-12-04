import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getConfig, updateConfig } from '../../src/services/student-feedback-config-service.js';
import { sendDueFeedbacks } from '../../src/services/student-feedback-scheduler-service.js';
import { createRequest } from '../../src/services/student-feedback-shared.js';
import { sendAdhocFeedback } from '../../src/services/student-feedback-trainer-service.js';
import { StudentFeedbackMilestone } from '../../src/constants/student-feedback.js';
import {
  CONFIG_MODEL,
  OTHER_TRAINER_ID,
  REQUEST_MODEL,
  STUDENT_ID,
  TEMPLATE_ID,
  TRAINER_ID,
  createPhotoWorld,
  seedConfig,
  seedLink,
} from '../helpers/student-feedback-photo-world.js';

const DAY_MS = 86400000;
// Sunday 2026-11-01 12:00 in Sao Paulo (UTC-3)
const LINKED_AT = new Date('2026-11-01T15:00:00Z');
// 09:00 America/Sao_Paulo seven days after the link
const D7_DUE = new Date('2026-11-08T12:00:00Z');
const ENABLED_BEFORE = new Date('2026-10-01T12:00:00Z');
const NOW = new Date('2026-11-04T18:00:00Z');
const SHIPPED_SWITCHES = Object.freeze({ autoSendEnabled: true, d7: false, d15: true, d21: true, d30: false, recurring: true });

// Stored config row of a trainer
function storedConfig(world, trainerId = TRAINER_ID) {
  return world.rows(CONFIG_MODEL).find((row) => row.trainerId === trainerId);
}

// Stored requests of the main student, in creation order
function storedRequests(world) {
  return world.rows(REQUEST_MODEL).filter((row) => row.studentId === STUDENT_ID);
}

// E-mail sender whose feedback senders only record their calls
function createEmailSender() {
  return {
    sendStudentFeedbackRequestEmail: vi.fn().mockResolvedValue(undefined),
    sendStudentFeedbackReminderEmail: vi.fn().mockResolvedValue(undefined),
  };
}

describe('student feedback photos switch', () => {
  let world;
  let emailSender;
  let logger;

  beforeEach(() => {
    world = createPhotoWorld();
    emailSender = createEmailSender();
    logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  });

  describe('getConfig', () => {
    it('reports photos off for a trainer that never saved', async () => {
      const config = await getConfig(world.prisma, TRAINER_ID);

      expect(config.photosEnabled).toBe(false);
    });

    it('reports the stored value', async () => {
      seedConfig(world, { photosEnabled: true });

      const config = await getConfig(world.prisma, TRAINER_ID);

      expect(config.photosEnabled).toBe(true);
    });

    it('reports photos off for another trainer that never turned them on', async () => {
      seedConfig(world, { photosEnabled: true });

      const config = await getConfig(world.prisma, OTHER_TRAINER_ID);

      expect(config.photosEnabled).toBe(false);
    });
  });

  describe('updateConfig', () => {
    it('stores photos on for a trainer that never saved and returns it', async () => {
      const config = await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, NOW);

      expect(config.photosEnabled).toBe(true);
      expect(storedConfig(world).photosEnabled).toBe(true);
    });

    it('stores photos off when the first save does not mention them', async () => {
      const config = await updateConfig(world.prisma, TRAINER_ID, { d7: false }, NOW);

      expect(config.photosEnabled).toBe(false);
      expect(storedConfig(world).photosEnabled).toBe(false);
    });

    it('turns the photos off again', async () => {
      seedConfig(world, { photosEnabled: true });

      const config = await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: false }, NOW);

      expect(config.photosEnabled).toBe(false);
      expect(storedConfig(world).photosEnabled).toBe(false);
    });

    it('keeps the photos switch when another field is saved', async () => {
      seedConfig(world, { photosEnabled: true });

      const config = await updateConfig(world.prisma, TRAINER_ID, { d15: false }, NOW);

      expect(config).toMatchObject({ photosEnabled: true, d15: false });
      expect(storedConfig(world).photosEnabled).toBe(true);
    });

    it('keeps every other setting when only the photos switch is saved', async () => {
      seedConfig(world, { ...SHIPPED_SWITCHES, enabledAt: ENABLED_BEFORE, responseWindowDays: 5 });

      const config = await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, NOW);

      expect(config).toMatchObject({ ...SHIPPED_SWITCHES, responseWindowDays: 5, photosEnabled: true });
      expect(storedConfig(world).enabledAt).toEqual(ENABLED_BEFORE);
    });

    it('does not turn auto-send on when the photos are turned on', async () => {
      const config = await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, NOW);

      expect(config.autoSendEnabled).toBe(false);
      expect(storedConfig(world).enabledAt ?? null).toBeNull();
    });
  });

  describe('createRequest', () => {
    const input = (extra = {}) => ({ trainerId: TRAINER_ID, studentId: STUDENT_ID, templateId: TEMPLATE_ID, milestone: StudentFeedbackMilestone.ADHOC, dueAt: null, now: NOW, ...extra });

    it('stores that the request asks for photos when told so', async () => {
      const request = await createRequest(world.prisma, input({ requestsPhotos: true }));

      expect(request.requestsPhotos).toBe(true);
      expect(storedRequests(world)[0].requestsPhotos).toBe(true);
    });

    it('stores that the request does not ask for photos when told so', async () => {
      await createRequest(world.prisma, input({ requestsPhotos: false }));

      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });

    it('stores that the request does not ask for photos when nothing is said', async () => {
      await createRequest(world.prisma, input());

      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });
  });

  describe('ad-hoc send', () => {
    beforeEach(() => {
      seedLink(world, { createdAt: LINKED_AT });
    });

    it('records that the request asks for photos when the trainer has them on', async () => {
      await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, NOW);

      const sent = await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      const [stored] = storedRequests(world);
      expect(stored).toMatchObject({ id: sent.id, milestone: StudentFeedbackMilestone.ADHOC, requestsPhotos: true });
    });

    it('records that the request does not ask for photos when the trainer has them off', async () => {
      await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: false }, NOW);

      await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });

    it('records that the request does not ask for photos when the trainer never saved a config', async () => {
      await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      expect(storedRequests(world)).toHaveLength(1);
      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });

    it('keeps the value of the request when the trainer turns the photos off afterwards', async () => {
      await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, NOW);
      await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: false }, new Date(NOW.getTime() + DAY_MS));

      expect(storedRequests(world)[0].requestsPhotos).toBe(true);
    });

    it('keeps a request sent with photos off as it was when the trainer turns them on afterwards', async () => {
      await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      await updateConfig(world.prisma, TRAINER_ID, { photosEnabled: true }, new Date(NOW.getTime() + DAY_MS));

      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });

    it('ignores the photos switch of another trainer', async () => {
      seedConfig(world, { trainerId: OTHER_TRAINER_ID, photosEnabled: true });

      await sendAdhocFeedback(world.prisma, emailSender, TRAINER_ID, STUDENT_ID, NOW, logger);

      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });
  });

  describe('scheduled send', () => {
    beforeEach(() => {
      seedLink(world, { createdAt: LINKED_AT });
    });

    it('records that the request asks for photos when the trainer has them on', async () => {
      seedConfig(world, { enabledAt: ENABLED_BEFORE, photosEnabled: true });

      await sendDueFeedbacks(world.prisma, emailSender, logger, D7_DUE);

      const [stored] = storedRequests(world);
      expect(stored).toMatchObject({ milestone: StudentFeedbackMilestone.D7, requestsPhotos: true });
    });

    it('records that the request does not ask for photos when the trainer has them off', async () => {
      seedConfig(world, { enabledAt: ENABLED_BEFORE, photosEnabled: false });

      await sendDueFeedbacks(world.prisma, emailSender, logger, D7_DUE);

      expect(storedRequests(world)).toHaveLength(1);
      expect(storedRequests(world)[0].requestsPhotos).toBe(false);
    });
  });
});
