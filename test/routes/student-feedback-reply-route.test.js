import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Holder of the in-memory world the mocked database client reads from
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({ $disconnect: async () => {} }, { get: (target, property) => target[property] ?? state.world?.prisma[property] }),
}));

import Fastify from 'fastify';
import { studentFeedbackRoutes } from '../../api/routes/student-feedback-route.js';
import { buildServer } from '../../api/server.js';
import emailHandler from '../../src/config/email-handler.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { Roles } from '../../src/constants/roles.js';
import {
  REPLY_MAX_LENGTH,
  StudentFeedbackErrorCode,
  StudentFeedbackMessageCode,
  StudentFeedbackMilestone,
  StudentFeedbackStatus,
} from '../../src/constants/student-feedback.js';
import enUS from '../../src/i18n/locales/en-US.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import {
  OTHER_TRAINER_ID,
  TRAINER_ID,
  createFeedbackWorld,
  seedAnsweredRequest,
  seedLink,
  seedReply,
  seedRequest,
  seedUser,
} from '../helpers/student-feedback-world.js';

const HOUR_MS = 3600000;
const DAY_MS = 24 * HOUR_MS;
const SERVER_LIFECYCLE_TIMEOUT_MS = 120000;
const HTTP_OK = 200;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const VALIDATION_CONTRACT = Object.freeze({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });

const STUDENT_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_STUDENT_ID = '33333333-3333-4333-8333-444444444444';
const ANSWERED_ID = '44444444-4444-4444-8444-444444444444';
const OPEN_ID = '44444444-4444-4444-8444-555555555555';
const UNKNOWN_ID = '99999999-9999-4999-8999-999999999999';
const TRAINER_USER_ID = `${TRAINER_ID}-user`;
const OTHER_TRAINER_USER_ID = `${OTHER_TRAINER_ID}-user`;
const COLLABORATOR_USER_ID = 'collaborator-bia';
const TEXT = 'Vamos subir a carga na próxima semana';
const AVATAR_KEY = 'avatars/rafael.png';

const INBOX_URL = '/trainer/student-feedbacks';
const LIST_URL = '/my/feedbacks';
const SUMMARY_URL = '/my/feedbacks/summary';
const HISTORY_URL = `/trainer/students/${STUDENT_ID}/feedbacks`;
const ITEM_KEYS = [
  'daysLeft',
  'estimatedMinutes',
  'expiresAt',
  'hasUnseenReply',
  'id',
  'milestone',
  'milestoneLabel',
  'questionCount',
  'repliedAt',
  'sentAt',
  'status',
  'statusLabel',
  'submittedAt',
  'title',
  'trainer',
];

// Reply endpoint of a feedback
function replyUrl(id = ANSWERED_ID) {
  return `${INBOX_URL}/${id}/reply`;
}

// Seen endpoint of a feedback
function seenUrl(id = ANSWERED_ID) {
  return `${LIST_URL}/${id}/reply/seen`;
}

// Label of a categorical value in a locale
function labelOf(locale, category, value) {
  return locale.categorical[category][value];
}

const NEW_ROUTES = [
  ['PUT', replyUrl()],
  ['GET', LIST_URL],
  ['GET', SUMMARY_URL],
  ['POST', seenUrl()],
];

describe('student feedback reply routes', () => {
  let app;
  let tokens;
  let send;
  let originalClient;

  function call(method, url, { as, payload, headers = {} } = {}) {
    return app.inject({ method, url, payload, headers: { ...headers, ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) } });
  }

  function putReply(payload, { id, as = 'trainer' } = {}) {
    return call('PUT', replyUrl(id), { as, payload });
  }

  function expectFeedbackError(res, statusCode, key) {
    expect(res.statusCode, res.body).toBe(statusCode);
    expect(res.json()).toMatchObject({ error: StudentFeedbackErrorCode[key], messageCode: StudentFeedbackMessageCode[key], message: expect.any(String) });
    expect(res.json()).toHaveProperty('details');
  }

  beforeAll(async () => {
    app = await buildServer({ logger: false, adminDb: { $disconnect: vi.fn() } });
    await app.ready();
    const tokenOf = (sub, roles) => app.jwt.sign({ sub, email: `${sub}@example.com`, roles });
    tokens = {
      trainer: tokenOf(TRAINER_USER_ID, [Roles.TRAINER]),
      otherTrainer: tokenOf(OTHER_TRAINER_USER_ID, [Roles.TRAINER]),
      student: tokenOf(STUDENT_ID, []),
      otherStudent: tokenOf(OTHER_STUDENT_ID, []),
    };
  }, SERVER_LIFECYCLE_TIMEOUT_MS);

  afterAll(async () => {
    await app?.close().catch(() => {});
  }, SERVER_LIFECYCLE_TIMEOUT_MS);

  beforeEach(() => {
    const world = createFeedbackWorld();
    state.world = world;
    world.setClock(new Date());
    seedUser(world, STUDENT_ID, 'Carla');
    seedUser(world, OTHER_STUDENT_ID, 'Davi');
    seedLink(world, { studentId: STUDENT_ID, createdAt: new Date(Date.now() - 60 * DAY_MS) });
    seedAnsweredRequest(world, { id: ANSWERED_ID, studentId: STUDENT_ID, sentAt: new Date(Date.now() - 10 * DAY_MS) });
    seedRequest(world, { id: OPEN_ID, studentId: STUDENT_ID, sentAt: new Date(Date.now() - DAY_MS) });
    originalClient = emailHandler.resendClient;
    send = vi.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null });
    emailHandler.resendClient = { emails: { send } };
  });

  afterEach(() => {
    emailHandler.resendClient = originalClient;
  });

  describe('access', () => {
    it.each(NEW_ROUTES)('rejects %s %s without a token with 401', async (method, url) => {
      const res = await call(method, url, { payload: method === 'PUT' ? { text: TEXT } : undefined });

      expect(res.statusCode).toBe(HTTP_UNAUTHORIZED);
    });

    it('rejects a reply from someone who is not a trainer with 403', async () => {
      const res = await putReply({ text: TEXT }, { as: 'student' });

      expect(res.statusCode).toBe(HTTP_FORBIDDEN);
      expect(res.json()).toMatchObject({ error: 'FORBIDDEN', messageCode: 'auth.forbidden' });
    });
  });

  describe('PUT /trainer/student-feedbacks/:id/reply', () => {
    it('returns exactly the contract: feedback id, read date and reply', async () => {
      const res = await putReply({ text: TEXT });

      expect(res.statusCode, res.body).toBe(HTTP_OK);
      expect(res.json()).toEqual({
        id: ANSWERED_ID,
        readAt: expect.any(String),
        trainerReply: { text: TEXT, createdAt: expect.any(String), updatedAt: null, seenAt: null },
      });
    });

    it('stores the trainer as the author when nobody acts for them', async () => {
      await putReply({ text: TEXT });

      expect(state.world.rows('studentFeedbackReply')[0]?.authorUserId).toBe(TRAINER_USER_ID);
    });

    it('e-mails the student', async () => {
      await putReply({ text: TEXT });

      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].to).toBe(`${STUDENT_ID}@example.com`);
      expect(JSON.stringify(send.mock.calls)).not.toContain(TEXT);
    });

    it('answers 200 when the e-mail provider is down', async () => {
      send.mockRejectedValue(new TypeError('provider down'));

      expect((await putReply({ text: TEXT })).statusCode).toBe(HTTP_OK);
    });

    it.each([
      ['no text', {}],
      ['a null text', { text: null }],
      ['an empty text', { text: '' }],
      ['a blank text', { text: '  \n ' }],
      ['a text above the maximum', { text: 'a'.repeat((REPLY_MAX_LENGTH ?? 2000) + 1) }],
    ])('rejects a body with %s with 400 and stores nothing', async (_scenario, payload) => {
      const res = await putReply(payload);

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) });
      expect(state.world.rows('studentFeedbackReply')).toHaveLength(0);
    });

    it('measures the maximum after trimming', async () => {
      const longest = 'a'.repeat(REPLY_MAX_LENGTH ?? 2000);

      const res = await putReply({ text: `  ${longest}\n` });

      expect(res.statusCode, res.body).toBe(HTTP_OK);
      expect(res.json().trainerReply.text).toBe(longest);
    });

    it('rejects an id that is not a uuid with 400', async () => {
      const res = await putReply({ text: TEXT }, { id: 'not-a-uuid' });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject(VALIDATION_CONTRACT);
    });

    it('answers 409 studentFeedback.notAnswered for an open feedback', async () => {
      expectFeedbackError(await putReply({ text: TEXT }, { id: OPEN_ID }), HTTP_CONFLICT, 'NOT_ANSWERED');
    });

    it.each([
      ['an unknown feedback', { id: UNKNOWN_ID }],
      ['the feedback of another trainer', { as: 'otherTrainer' }],
    ])('answers 404 for %s', async (_scenario, options) => {
      expectFeedbackError(await putReply({ text: TEXT }, options), HTTP_NOT_FOUND, 'NOT_FOUND');
    });

    it('stores the real person as the author when a collaborator acts for the trainer', async () => {
      const acting = Fastify({ logger: false });
      acting.decorateRequest('user', null);
      acting.decorateRequest('actor', null);
      acting.addHook('onRequest', async (request) => {
        request.user = { id: TRAINER_USER_ID, roles: [Roles.TRAINER] };
        request.actor = { id: COLLABORATOR_USER_ID, email: null };
      });
      await acting.register(studentFeedbackRoutes);

      const res = await acting.inject({ method: 'PUT', url: replyUrl(), headers: { authorization: 'Bearer acting' }, payload: { text: TEXT } });
      await acting.close();

      expect(res.statusCode, res.body).toBe(HTTP_OK);
      expect(state.world.rows('studentFeedbackReply')[0].authorUserId).toBe(COLLABORATOR_USER_ID);
      expect(res.body).not.toContain(COLLABORATOR_USER_ID);
    });
  });

  describe('GET /my/feedbacks', () => {
    it('returns the items with exactly the contract fields, the most recent first', async () => {
      const res = await call('GET', LIST_URL, { as: 'student' });

      expect(res.statusCode, res.body).toBe(HTTP_OK);
      const { items, nextCursor } = res.json();
      expect(items.map((item) => item.id)).toEqual([OPEN_ID, ANSWERED_ID]);
      expect(nextCursor).toBeNull();
      for (const item of items) expect(Object.keys(item).sort()).toEqual(ITEM_KEYS);
    });

    it.each([
      ['pt-BR', ptBR],
      ['en-US', enUS],
    ])('labels the milestone and the status in %s', async (language, locale) => {
      const res = await call('GET', LIST_URL, { as: 'student', headers: { 'app-language': language } });

      expect(res.json().items?.[1]).toMatchObject({
        milestoneLabel: labelOf(locale, 'studentFeedbackMilestone', StudentFeedbackMilestone.D7),
        statusLabel: labelOf(locale, 'studentFeedbackStatus', StudentFeedbackStatus.ANSWERED),
      });
    });

    it('resolves the stored avatar of the trainer into a URL', async () => {
      state.world.rows('user').find((user) => user.id === TRAINER_USER_ID).avatarUrl = AVATAR_KEY;
      vi.spyOn(s3BucketHandler, 'resolveUrl').mockImplementation(async (key) => (key ? `https://cdn.example.com/${key}` : null));

      const res = await call('GET', LIST_URL, { as: 'student' });

      expect(res.json().items?.[0].trainer).toEqual({ name: 'Rafael Silva', avatarUrl: `https://cdn.example.com/${AVATAR_KEY}` });
    });

    it('pages with limit and cursor', async () => {
      const first = await call('GET', `${LIST_URL}?limit=1`, { as: 'student' });
      const second = await call('GET', `${LIST_URL}?limit=1&cursor=${first.json().nextCursor}`, { as: 'student' });

      expect(first.json().items?.map((item) => item.id)).toEqual([OPEN_ID]);
      expect(second.json().items?.map((item) => item.id)).toEqual([ANSWERED_ID]);
      expect(second.json().nextCursor).toBeNull();
    });

    it.each([
      ['a limit of zero', 'limit=0'],
      ['a limit above 50', 'limit=51'],
      ['a limit that is not a number', 'limit=many'],
      ['a cursor that is not a uuid', 'cursor=not-a-uuid'],
    ])('rejects %s with 400 validation.failed', async (_scenario, query) => {
      const res = await call('GET', `${LIST_URL}?${query}`, { as: 'student' });

      expect(res.statusCode).toBe(HTTP_BAD_REQUEST);
      expect(res.json()).toMatchObject(VALIDATION_CONTRACT);
    });

    it('accepts the maximum limit of 50', async () => {
      expect((await call('GET', `${LIST_URL}?limit=50`, { as: 'student' })).statusCode).toBe(HTTP_OK);
    });

    it('shows nothing of another student', async () => {
      expect((await call('GET', LIST_URL, { as: 'otherStudent' })).json()).toEqual({ items: [], nextCursor: null });
    });
  });

  describe('GET /my/feedbacks/summary', () => {
    it('is not taken as the id of a feedback', async () => {
      const res = await call('GET', SUMMARY_URL, { as: 'student' });

      expect(res.statusCode, res.body).toBe(HTTP_OK);
      expect(res.json()).toEqual({ answeredCount: 1, openCount: 1, unseenReplyCount: 0, latestUnseenReply: null });
    });

    it('returns the latest unseen reply with the label of its milestone', async () => {
      const { createdAt } = seedReply(state.world, ANSWERED_ID);

      const res = await call('GET', SUMMARY_URL, { as: 'student' });

      expect(res.json()).toMatchObject({ unseenReplyCount: 1 });
      expect(res.json().latestUnseenReply).toEqual({
        feedbackId: ANSWERED_ID,
        milestone: StudentFeedbackMilestone.D7,
        milestoneLabel: labelOf(ptBR, 'studentFeedbackMilestone', StudentFeedbackMilestone.D7),
        submittedAt: expect.any(String),
        repliedAt: createdAt.toISOString(),
      });
    });
  });

  describe('POST /my/feedbacks/:id/reply/seen', () => {
    it('returns the seen date, the same on a second call', async () => {
      seedReply(state.world, ANSWERED_ID);

      const first = await call('POST', seenUrl(), { as: 'student' });
      const second = await call('POST', seenUrl(), { as: 'student' });

      expect(first.statusCode, first.body).toBe(HTTP_OK);
      expect(first.json()).toEqual({ seenAt: expect.any(String) });
      expect(second.json()).toEqual(first.json());
    });

    it('answers 404 studentFeedback.notFound without a reply', async () => {
      expectFeedbackError(await call('POST', seenUrl(), { as: 'student' }), HTTP_NOT_FOUND, 'NOT_FOUND');
    });

    it('answers 404 studentFeedback.notFound to another student', async () => {
      seedReply(state.world, ANSWERED_ID);

      expectFeedbackError(await call('POST', seenUrl(), { as: 'otherStudent' }), HTTP_NOT_FOUND, 'NOT_FOUND');
    });
  });

  describe('new fields of the existing reads', () => {
    let reply;

    beforeEach(() => {
      reply = seedReply(state.world, ANSWERED_ID, { text: TEXT });
    });

    it('GET /my/feedbacks/:id returns the submit date and the reply, without author or seen date', async () => {
      const res = await call('GET', `${LIST_URL}/${ANSWERED_ID}`, { as: 'student' });

      expect(res.json().submittedAt).toEqual(expect.any(String));
      expect(res.json().trainerReply).toEqual({ text: TEXT, createdAt: reply.createdAt.toISOString(), updatedAt: null });
    });

    it('GET /my/feedbacks/:id returns null for both on an open feedback', async () => {
      const res = await call('GET', `${LIST_URL}/${OPEN_ID}`, { as: 'student' });

      expect(res.json()).toMatchObject({ submittedAt: null, trainerReply: null });
    });

    it('GET /trainer/students/:studentId/feedbacks returns the reply of each feedback', async () => {
      const res = await call('GET', HISTORY_URL, { as: 'trainer' });

      expect(res.json().feedbacks.map((feedback) => feedback.trainerReply)).toEqual([
        { text: TEXT, createdAt: reply.createdAt.toISOString(), updatedAt: null, seenAt: null },
        null,
      ]);
    });

    it('GET /trainer/student-feedbacks returns the reply date of each item', async () => {
      const res = await call('GET', INBOX_URL, { as: 'trainer' });

      expect(res.json().items.map((item) => item.repliedAt)).toEqual([null, reply.createdAt.toISOString()]);
    });
  });
});
