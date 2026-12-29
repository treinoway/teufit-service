import 'dotenv/config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { auth, createUser } from '../helpers/nutrition-e2e.js';
import { prisma } from '../../src/db.js';
import emailHandler from '../../src/config/email-handler.js';
import { COLLABORATION_HEADER, CollaboratorArea, CollaboratorLevel, CollaboratorMessageCode } from '../../src/constants/collaborator.js';
import {
  REPLY_MAX_LENGTH,
  StudentFeedbackErrorCode,
  StudentFeedbackMessageCode,
  StudentFeedbackMilestone,
  StudentFeedbackPillar,
  StudentFeedbackQuestionType,
  StudentFeedbackStatus,
} from '../../src/constants/student-feedback.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const HTTP = Object.freeze({ OK: 200, CREATED: 201, BAD_REQUEST: 400, UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, CONFLICT: 409 });
const UNIQUE_VIOLATION_CODE = 'P2002';
const UNKNOWN_UUID = '00000000-0000-4000-8000-000000000000';
const INBOX_URL = '/trainer/student-feedbacks';
const LIST_URL = '/my/feedbacks';
const SUMMARY_URL = '/my/feedbacks/summary';
const TEXT = 'Vamos subir a carga na próxima semana';
const EDITED_TEXT = 'Vamos manter a carga e cuidar do sono';
const TRAINER_NAME = Object.freeze({ firstName: 'Rafael', lastName: 'Silva' });
const TRAINER_FULL_NAME = 'Rafael Silva';
const TEMPLATE_QUESTIONS = [
  { order: 1, text: 'Como foi tua adesão aos treinos?', type: StudentFeedbackQuestionType.SCORE, pillar: StudentFeedbackPillar.TRAINING_ADHERENCE, required: true },
];

// Reply endpoint of a feedback
function replyUrl(id) {
  return `${INBOX_URL}/${id}/reply`;
}

// Seen endpoint of a feedback
function seenUrl(id) {
  return `${LIST_URL}/${id}/reply/seen`;
}

// Signs a user up and turns it into a trainer with a name
async function createTrainer(app) {
  const { userId, accessToken } = await createUser(app, 'reply-trainer');
  const become = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: auth(accessToken) });
  expect(become.statusCode).toBe(HTTP.OK);
  await prisma.user.update({ where: { id: userId }, data: TRAINER_NAME });
  const { id: trainerId } = await prisma.trainer.findUnique({ where: { userId }, select: { id: true } });
  return { userId, trainerId, accessToken: become.json().token.accessToken };
}

// Signs a student up and links it to the trainer
async function createStudent(app, trainerId) {
  const student = await createUser(app, 'reply-student');
  await prisma.trainerStudent.create({ data: { trainerId, studentId: student.userId } });
  return student;
}

// Id of a general template: the migration seeds one, but a cascading truncate may have removed it
async function ensureGeneralTemplate() {
  const existing = await prisma.studentFeedbackTemplate.findFirst({ where: { isGeneral: true, deletedAt: null }, select: { id: true } });
  if (existing) return existing.id;
  const created = await prisma.studentFeedbackTemplate.create({
    data: { isGeneral: true, name: 'Padrão TeuFit', version: 1, questions: { create: TEMPLATE_QUESTIONS } },
  });
  return created.id;
}

// Asserts the unified error contract with a student-feedback code
function expectFeedbackError(res, statusCode, key) {
  expect(res.statusCode, res.body).toBe(statusCode);
  expect(res.json()).toMatchObject({ error: StudentFeedbackErrorCode[key], messageCode: StudentFeedbackMessageCode[key], message: expect.any(String) });
  expect(res.json()).toHaveProperty('details');
}

e2eDescribe('e2e: trainer reply to student feedbacks', () => {
  let app;
  let trainer;
  let student;
  let templateId;
  let emailSpy;

  function seedFeedback(daysAgo, overrides = {}) {
    const sentAt = new Date(Date.now() - daysAgo * DAY_MS);
    return prisma.studentFeedbackRequest.create({
      data: {
        trainerId: trainer.trainerId,
        studentId: student.userId,
        templateId,
        milestone: StudentFeedbackMilestone.ADHOC,
        status: StudentFeedbackStatus.ANSWERED,
        sentAt,
        expiresAt: new Date(sentAt.getTime() + 3 * DAY_MS),
        submittedAt: new Date(sentAt.getTime() + HOUR_MS),
        overallIndex: 80,
        band: 'good',
        ...overrides,
      },
    });
  }

  function seedPending(daysAgo, overrides = {}) {
    return seedFeedback(daysAgo, { status: StudentFeedbackStatus.PENDING, submittedAt: null, overallIndex: null, band: null, ...overrides });
  }

  function putReply(id, text = TEXT, { by = trainer, headers = {} } = {}) {
    return app.inject({ method: 'PUT', url: replyUrl(id), headers: { ...auth(by.accessToken), ...headers }, payload: { text } });
  }

  function get(url, by = student) {
    return app.inject({ method: 'GET', url, headers: auth(by.accessToken) });
  }

  function markSeen(id, by = student) {
    return app.inject({ method: 'POST', url: seenUrl(id), headers: auth(by.accessToken) });
  }

  async function createCollaborator(level) {
    await provisionTrainerPlan(trainer.trainerId);
    const collaborator = await createUser(app, 'reply-collaborator');
    const invited = await app.inject({
      method: 'POST',
      url: '/trainer/collaborators',
      headers: auth(trainer.accessToken),
      payload: { email: collaborator.email, permissions: { [CollaboratorArea.FEEDBACKS]: level } },
    });
    expect(invited.statusCode, invited.body).toBe(HTTP.CREATED);
    const { id } = invited.json();
    const accepted = await app.inject({ method: 'POST', url: `/my/collaborations/${id}/accept`, headers: auth(collaborator.accessToken), payload: {} });
    expect(accepted.statusCode, accepted.body).toBe(HTTP.OK);
    return { by: collaborator, headers: { [COLLABORATION_HEADER]: id } };
  }

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    emailSpy = vi.spyOn(emailHandler, 'sendStudentFeedbackReplyEmail').mockResolvedValue({ data: { id: 'email-id' }, error: null });
    vi.spyOn(emailHandler, 'sendCollaboratorInviteEmail').mockResolvedValue({ data: { id: 'email-id' } });
    templateId = await ensureGeneralTemplate();
    trainer = await createTrainer(app);
    student = await createStudent(app, trainer.trainerId);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('from the reply to the student', () => {
    it('stores the reply, marks the feedback as read and shows both to trainer and student', async () => {
      const { id } = await seedFeedback(5);

      const res = await putReply(id);

      expect(res.statusCode, res.body).toBe(HTTP.OK);
      const { readAt, trainerReply } = res.json();
      expect(res.json().id).toBe(id);
      expect(Number.isNaN(Date.parse(readAt))).toBe(false);
      expect(trainerReply).toEqual({ text: TEXT, createdAt: expect.any(String), updatedAt: null, seenAt: null });

      const inbox = (await get(INBOX_URL, trainer)).json();
      expect(inbox.summary.unreadCount).toBe(0);
      expect(inbox.items[0]).toMatchObject({ id, readAt, repliedAt: trainerReply.createdAt });

      const history = (await get(`/trainer/students/${student.userId}/feedbacks`, trainer)).json();
      expect(history.feedbacks[0].trainerReply).toEqual(trainerReply);

      const detail = (await get(`${LIST_URL}/${id}`)).json();
      expect(detail.submittedAt).toEqual(expect.any(String));
      expect(detail.trainerReply).toEqual({ text: TEXT, createdAt: trainerReply.createdAt, updatedAt: null });
    });

    it('marks the reply as seen once and takes it out of the summary', async () => {
      const { id } = await seedFeedback(5);
      const { trainerReply } = (await putReply(id)).json();
      const before = await get(SUMMARY_URL);
      expect(before.json()).toMatchObject({ answeredCount: 1, openCount: 0, unseenReplyCount: 1 });
      expect(before.json().latestUnseenReply).toMatchObject({ feedbackId: id, milestoneLabel: expect.any(String), repliedAt: trainerReply.createdAt });

      const first = await markSeen(id);
      const second = await markSeen(id);

      expect(first.statusCode, first.body).toBe(HTTP.OK);
      expect(first.json()).toEqual({ seenAt: expect.any(String) });
      expect(second.json()).toEqual(first.json());
      expect((await get(SUMMARY_URL)).json()).toEqual({ answeredCount: 1, openCount: 0, unseenReplyCount: 0, latestUnseenReply: null });
    });

    it('replaces the text on an edit, without a second e-mail or a change to the seen date', async () => {
      const { id } = await seedFeedback(5);
      const created = (await putReply(id)).json();
      const { seenAt } = (await markSeen(id)).json();

      const edited = await putReply(id, EDITED_TEXT);

      expect(edited.statusCode, edited.body).toBe(HTTP.OK);
      expect(edited.json().readAt).toBe(created.readAt);
      expect(edited.json().trainerReply).toEqual({ text: EDITED_TEXT, createdAt: created.trainerReply.createdAt, updatedAt: expect.any(String), seenAt });
      expect(await prisma.studentFeedbackReply.count({ where: { requestId: id } })).toBe(1);
      expect(emailSpy).toHaveBeenCalledTimes(1);
      expect((await get(SUMMARY_URL)).json().unseenReplyCount).toBe(0);
    });

    it('e-mails the student without the text', async () => {
      const { id } = await seedFeedback(5);

      await putReply(id);

      expect(emailSpy).toHaveBeenCalledTimes(1);
      expect(emailSpy.mock.calls[0][0]).toMatchObject({ to: student.email, trainerName: TRAINER_FULL_NAME });
      expect(JSON.stringify(emailSpy.mock.calls)).not.toContain(TEXT);
    });

    it('stores the reply when the e-mail fails', async () => {
      emailSpy.mockRejectedValue(new TypeError('provider down'));
      const { id } = await seedFeedback(5);

      expect((await putReply(id)).statusCode).toBe(HTTP.OK);
      expect(await prisma.studentFeedbackReply.count({ where: { requestId: id } })).toBe(1);
    });

    it('keeps one reply and sends one e-mail when two first replies race', async () => {
      const { id } = await seedFeedback(5);

      const results = await Promise.all([putReply(id), putReply(id, EDITED_TEXT)]);

      expect(results.map((res) => res.statusCode)).toEqual([HTTP.OK, HTTP.OK]);
      expect(await prisma.studentFeedbackReply.count({ where: { requestId: id } })).toBe(1);
      expect(emailSpy).toHaveBeenCalledTimes(1);
    });

    it('holds a single reply per feedback at the database', async () => {
      const { id } = await seedFeedback(5);
      await putReply(id);

      await expect(prisma.studentFeedbackReply.create({ data: { requestId: id, text: EDITED_TEXT } })).rejects.toMatchObject({ code: UNIQUE_VIOLATION_CODE });
    });
  });

  describe('refusals of the reply', () => {
    it.each([
      ['pending', { status: StudentFeedbackStatus.PENDING }],
      ['expired', { status: StudentFeedbackStatus.EXPIRED }],
    ])('answers 409 studentFeedback.notAnswered for a feedback %s', async (_scenario, overrides) => {
      const { id } = await seedPending(1, overrides);

      expectFeedbackError(await putReply(id), HTTP.CONFLICT, 'NOT_ANSWERED');
    });

    it('answers 404 for an unknown feedback and for one of another trainer, storing nothing', async () => {
      const { id } = await seedFeedback(5);
      const otherTrainer = await createTrainer(app);

      expectFeedbackError(await putReply(UNKNOWN_UUID), HTTP.NOT_FOUND, 'NOT_FOUND');
      expectFeedbackError(await putReply(id, TEXT, { by: otherTrainer }), HTTP.NOT_FOUND, 'NOT_FOUND');
      expect(await prisma.studentFeedbackReply.count()).toBe(0);
    });

    it('answers 404 once the student is no longer linked to the trainer', async () => {
      const { id } = await seedFeedback(5);
      await prisma.trainerStudent.deleteMany({ where: { trainerId: trainer.trainerId, studentId: student.userId } });

      expectFeedbackError(await putReply(id), HTTP.NOT_FOUND, 'NOT_FOUND');
      expect(await prisma.studentFeedbackReply.count()).toBe(0);
    });

    it.each([
      ['empty', ''],
      ['blank', '   \n '],
      ['above the maximum', 'a'.repeat(REPLY_MAX_LENGTH + 1)],
    ])('answers 400 for a text that is %s and stores nothing', async (_scenario, text) => {
      const { id } = await seedFeedback(5);

      const res = await putReply(id, text);

      expect(res.statusCode).toBe(HTTP.BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) });
      expect(await prisma.studentFeedbackReply.count()).toBe(0);
    });

    it('answers 403 to someone who is not a trainer', async () => {
      const { id } = await seedFeedback(5);

      expect((await putReply(id, TEXT, { by: student })).statusCode).toBe(HTTP.FORBIDDEN);
    });
  });

  describe('collaborators', () => {
    it('refuses a collaborator with view on feedbacks with 403', async () => {
      const { id } = await seedFeedback(5);
      const collaborator = await createCollaborator(CollaboratorLevel.VIEW);

      const res = await putReply(id, TEXT, collaborator);

      expect(res.statusCode, res.body).toBe(HTTP.FORBIDDEN);
      expect(res.json()).toMatchObject({
        messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
        details: { area: CollaboratorArea.FEEDBACKS, required: CollaboratorLevel.EDIT },
      });
      expect(await prisma.studentFeedbackReply.count()).toBe(0);
    });

    it('stores the reply of a collaborator with edit under their name while the student sees the trainer', async () => {
      const { id } = await seedFeedback(5);
      const collaborator = await createCollaborator(CollaboratorLevel.EDIT);

      const res = await putReply(id, TEXT, collaborator);

      expect(res.statusCode, res.body).toBe(HTTP.OK);
      const stored = await prisma.studentFeedbackReply.findUnique({ where: { requestId: id } });
      expect(stored.authorUserId).toBe(collaborator.by.userId);
      const detail = await get(`${LIST_URL}/${id}`);
      expect(detail.json().trainer.name).toBe(TRAINER_FULL_NAME);
      expect(detail.body).not.toContain(collaborator.by.userId);
      expect(emailSpy.mock.calls[0][0].trainerName).toBe(TRAINER_FULL_NAME);
    });
  });

  describe('GET /my/feedbacks', () => {
    it('lists the answered and open feedbacks of the student, never the expired ones or those of others', async () => {
      const answered = await seedFeedback(10);
      const open = await seedPending(1);
      await seedPending(8);
      await seedPending(9, { status: StudentFeedbackStatus.EXPIRED });
      const otherStudent = await createStudent(app, trainer.trainerId);
      await seedFeedback(2, { studentId: otherStudent.userId });

      const res = await get(LIST_URL);

      expect(res.statusCode, res.body).toBe(HTTP.OK);
      const { items, nextCursor } = res.json();
      expect(items.map((item) => item.id)).toEqual([open.id, answered.id]);
      expect(nextCursor).toBeNull();
      expect(items[0]).toMatchObject({
        milestoneLabel: expect.any(String),
        statusLabel: expect.any(String),
        trainer: { name: TRAINER_FULL_NAME, avatarUrl: null },
        submittedAt: null,
        repliedAt: null,
        hasUnseenReply: false,
      });
      for (const field of ['overallIndex', 'band', 'pillars', 'pillarScores']) expect(items[1]).not.toHaveProperty(field);
    });

    it('walks the pages without repeating or skipping, even for feedbacks sent at the same instant', async () => {
      const sentAt = new Date(Date.now() - 10 * DAY_MS);
      const tied = [await seedFeedback(10, { sentAt }), await seedFeedback(10, { sentAt }), await seedFeedback(10, { sentAt })];
      const newest = await seedFeedback(5);

      const first = (await get(`${LIST_URL}?limit=2`)).json();
      const second = (await get(`${LIST_URL}?limit=2&cursor=${first.nextCursor}`)).json();

      const tiedIds = tied.map((feedback) => feedback.id).sort().reverse();
      expect([...first.items, ...second.items].map((item) => item.id)).toEqual([newest.id, ...tiedIds]);
      expect(second.nextCursor).toBeNull();
    });

    it.each(['limit=0', 'limit=51', 'cursor=not-a-uuid'])('rejects ?%s with the validation error contract', async (query) => {
      const res = await get(`${LIST_URL}?${query}`);

      expect(res.statusCode).toBe(HTTP.BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
    });
  });

  describe('access of the student routes', () => {
    it('serves the summary instead of taking it as the id of a feedback', async () => {
      const res = await get(SUMMARY_URL);

      expect(res.statusCode, res.body).toBe(HTTP.OK);
      expect(res.json()).toEqual({ answeredCount: 0, openCount: 0, unseenReplyCount: 0, latestUnseenReply: null });
    });

    it('answers 404 when the reply is of another student or does not exist', async () => {
      const { id } = await seedFeedback(5);
      const otherStudent = await createStudent(app, trainer.trainerId);

      expectFeedbackError(await markSeen(id), HTTP.NOT_FOUND, 'NOT_FOUND');
      await putReply(id);
      expectFeedbackError(await markSeen(id, otherStudent), HTTP.NOT_FOUND, 'NOT_FOUND');
      expect((await prisma.studentFeedbackReply.findUnique({ where: { requestId: id } })).seenAt).toBeNull();
    });

    it.each([
      ['PUT', replyUrl(UNKNOWN_UUID), { text: TEXT }],
      ['GET', LIST_URL, undefined],
      ['GET', SUMMARY_URL, undefined],
      ['POST', seenUrl(UNKNOWN_UUID), undefined],
    ])('rejects %s %s without a token with 401', async (method, url, payload) => {
      expect((await app.inject({ method, url, payload })).statusCode).toBe(HTTP.UNAUTHORIZED);
    });
  });
});
