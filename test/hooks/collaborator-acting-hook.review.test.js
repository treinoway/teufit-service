import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { buildErrorPayload, normalizeError } from '../../src/errors/index.js';
import { createCollaboratorActingHook, createCollaboratorActivityHook } from '../../api/hooks/collaborator-acting-hook.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
  COLLABORATOR_DENIED_STATUS,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  LONG_AGO,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STUDENT_ID,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { STUDENTS, LIBRARY, CHALLENGES } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const { CREATE, DELETE } = CollaboratorActivityVerb;
const BATCH_DELETE_URL = '/trainer/exercise-templates/batch-delete';
const PREVIEW_URL = '/trainer/challenges/preview-participants';
const OK = 200;
const PREVIEW_BODY = { studentIds: [], count: 0 };
const COLLABORATOR = { id: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, roles: [], status: UserStatus.ACTIVE };

// Registers routes tagged with the config overrides under review (collaboratorVerb, collaboratorLevel) and plain ones.
function registerRoutes(app) {
  const students = { collaboratorArea: STUDENTS };
  app.get('/trainer/students', { config: students }, async () => []);
  app.post('/trainer/students/:studentId/notes', { config: students }, async (_request, reply) => reply.status(201).send({ created: true }));
  app.post('/trainer/exercise-templates', { config: { collaboratorArea: LIBRARY } }, async (_request, reply) => reply.status(201).send({ created: true }));
  app.post(BATCH_DELETE_URL, { config: { collaboratorArea: LIBRARY, collaboratorVerb: DELETE } }, async () => ({ deletedCount: 2 }));
  app.post(PREVIEW_URL, { config: { collaboratorArea: CHALLENGES, collaboratorLevel: VIEW } }, async () => PREVIEW_BODY);
  app.put('/trainer/branding', async () => ({ saved: true }));
}

// Builds a Fastify app with the real error contract, the collaborator as authenticated user and the collaborator hooks.
async function buildApp(world) {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, request, reply) => {
    const normalized = normalizeError(error, request.language);
    return reply.status(normalized.httpStatus).send(buildErrorPayload(normalized));
  });
  app.addHook('onRequest', async (request) => {
    request.user = { ...COLLABORATOR };
  });
  app.addHook('onRequest', createCollaboratorActingHook({ prisma: world.prisma }));
  app.addHook('onResponse', createCollaboratorActivityHook({ prisma: world.prisma }));
  registerRoutes(app);
  await app.ready();
  return app;
}

describe('collaborator-acting-hook review findings', () => {
  let app;
  let world;

  const setup = async (permissions, overrides = {}) => {
    world = seedCollaboratorWorld({ collaborations: [collaborationRow({ permissions: permissionsWith(permissions), ...overrides })] });
    app = await buildApp(world);
  };
  const collaboration = () => world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID });
  const acting = async (method, url, payload) => {
    const res = await app.inject({ method, url, payload, headers: { [COLLABORATION_HEADER]: collaboration().id } });
    await settle();
    return res;
  };
  const actionRows = () => world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.ACTION });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(async () => {
    await settle();
    if (app) await app.close();
    app = null;
    vi.useRealTimers();
  });

  describe('route config collaboratorVerb overrides the verb logged for the method', () => {
    it('should log a POST tagged collaboratorVerb: delete (batch delete) with verb delete', async () => {
      await setup({ [LIBRARY]: EDIT });

      await acting('POST', BATCH_DELETE_URL, { ids: [] });

      expect(actionRows()).toEqual([expect.objectContaining({ area: LIBRARY, verb: DELETE, statusCode: OK })]);
    });

    it('should log a denied attempt on that route with verb delete as well', async () => {
      await setup({ [LIBRARY]: VIEW });

      const res = await acting('POST', BATCH_DELETE_URL, { ids: [] });

      expect(res.statusCode).toBe(COLLABORATOR_DENIED_STATUS);
      expect(actionRows()).toEqual([expect.objectContaining({ verb: DELETE, statusCode: COLLABORATOR_DENIED_STATUS })]);
    });

    it('should keep logging a POST without the override as create', async () => {
      await setup({ [LIBRARY]: EDIT });

      await acting('POST', '/trainer/exercise-templates', {});

      expect(actionRows()).toEqual([expect.objectContaining({ verb: CREATE })]);
    });
  });

  describe("route config collaboratorLevel: 'view' on a POST", () => {
    it('should let a collaborator with view on the area through the hook', async () => {
      await setup({ [CHALLENGES]: VIEW });

      const res = await acting('POST', PREVIEW_URL, { mode: 'all' });

      expect(res.statusCode).toBe(OK);
      expect(res.json()).toEqual(PREVIEW_BODY);
    });

    it('should store no activity row for it (a read, even sent as POST)', async () => {
      await setup({ [CHALLENGES]: VIEW });

      await acting('POST', PREVIEW_URL, { mode: 'all' });

      expect(actionRows()).toEqual([]);
    });

    it('should refuse a collaborator without access with 403 permissionDenied requiring view', async () => {
      await setup({ [CHALLENGES]: NONE });

      const res = await acting('POST', PREVIEW_URL, { mode: 'all' });

      expect(res.statusCode).toBe(COLLABORATOR_DENIED_STATUS);
      expect(res.json()).toMatchObject({
        messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
        details: { area: CHALLENGES, required: VIEW },
      });
    });
  });

  describe('lastActiveAt is touched only once every check passed', () => {
    it.each([
      ['never active', null],
      ['active long ago', LONG_AGO],
    ])('should keep lastActiveAt (%s) when the route has no area (routeNotAllowed)', async (_label, lastActiveAt) => {
      await setup({ [STUDENTS]: EDIT }, { lastActiveAt });

      const res = await acting('PUT', '/trainer/branding', {});

      expect(res.json().messageCode).toBe(CollaboratorMessageCode.ROUTE_NOT_ALLOWED);
      expect(collaboration().lastActiveAt).toEqual(lastActiveAt);
    });

    it.each([
      ['never active', null],
      ['active long ago', LONG_AGO],
    ])('should keep lastActiveAt (%s) when the level is not enough (permissionDenied)', async (_label, lastActiveAt) => {
      await setup({ [STUDENTS]: VIEW }, { lastActiveAt });

      const res = await acting('POST', `/trainer/students/${STUDENT_ID}/notes`, {});

      expect(res.json().messageCode).toBe(CollaboratorMessageCode.PERMISSION_DENIED);
      expect(collaboration().lastActiveAt).toEqual(lastActiveAt);
    });

    it('should touch lastActiveAt when the request is allowed', async () => {
      await setup({ [STUDENTS]: VIEW });

      await acting('GET', '/trainer/students');

      expect(collaboration().lastActiveAt).toEqual(NOW);
    });
  });
});
