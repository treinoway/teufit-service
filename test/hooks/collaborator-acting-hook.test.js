import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { buildErrorPayload, normalizeError } from '../../src/errors/index.js';
import { createCollaboratorActingHook, createCollaboratorActivityHook } from '../../api/hooks/collaborator-acting-hook.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  STRANGER_EMAIL,
  STUDENT_ID,
  UNKNOWN_ID,
  allEditPermissions,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { PENDING, ACTIVE, DECLINED, EXPIRED, REVOKED, REMOVED, LEFT } = CollaborationStatus;
const { STUDENTS, LIBRARY, AI } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const { ACTION } = CollaboratorActivityKind;
const { CREATE, UPDATE, DELETE } = CollaboratorActivityVerb;
const TEST_USER_HEADER = 'x-test-user';
const FORBIDDEN = 403;
const EXERCISE_TEMPLATE_ID = '66666666-1111-4666-8666-666666666666';
const CREATED_BODY = { created: true };

const AUTHENTICATED_USERS = {
  [OWNER_USER_ID]: { id: OWNER_USER_ID, email: OWNER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE },
  [COLLABORATOR_USER_ID]: { id: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, roles: [], status: UserStatus.ACTIVE },
  [STRANGER_USER_ID]: { id: STRANGER_USER_ID, email: STRANGER_EMAIL, roles: [], status: UserStatus.ACTIVE },
};

// Answers who the request runs as after the hooks: the (possibly rewritten) user and the real person acting.
function echoIdentity(request) {
  return { user: request.user, actor: request.actor ?? null };
}

// Registers the tagged and untagged routes the hook is exercised against.
function registerRoutes(app) {
  const students = { collaboratorArea: STUDENTS };
  const library = { collaboratorArea: LIBRARY };
  app.get('/trainer/students', { config: students }, echoIdentity);
  app.post('/trainer/students/:studentId/notes', { config: students }, async (_request, reply) => reply.status(201).send(CREATED_BODY));
  app.patch('/trainer/students/:studentId', { config: students }, async () => ({ updated: true }));
  app.put('/trainer/students/:studentId/goals', { config: students }, async () => ({ updated: true }));
  app.post('/trainer/students/:studentId/conflict', { config: students }, async (_request, reply) => reply.status(409).send({
    error: 'CONFLICT',
    messageCode: 'resource.conflict',
    message: 'Conflict',
    details: {},
  }));
  app.get('/trainer/students/:studentId/report', { config: { ...students, collaboratorLevel: EDIT } }, echoIdentity);
  app.get(
    '/trainer/exercise-templates',
    { config: { ...library, alsoAllowedBy: [{ area: STUDENTS, level: EDIT }] } },
    echoIdentity,
  );
  app.post('/trainer/exercise-templates', { config: library }, async (_request, reply) => reply.status(201).send(CREATED_BODY));
  app.delete('/trainer/exercise-templates/:id', { config: library }, async (_request, reply) => reply.status(204).send());
  app.get('/trainer/ai/conversations', { config: { collaboratorArea: AI } }, echoIdentity);
  app.get('/trainer/platform-plan', echoIdentity);
  app.put('/trainer/branding', async () => ({ saved: true }));
}

// Builds a Fastify app with the real error contract, a header-driven authenticated user and the collaborator hooks.
async function buildApp(world) {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, request, reply) => {
    const normalized = normalizeError(error, request.language);
    return reply.status(normalized.httpStatus).send(buildErrorPayload(normalized));
  });
  app.addHook('onRequest', async (request) => {
    const user = AUTHENTICATED_USERS[request.headers[TEST_USER_HEADER]];
    if (user) request.user = { ...user };
  });
  app.addHook('onRequest', createCollaboratorActingHook({ prisma: world.prisma }));
  app.addHook('onResponse', createCollaboratorActivityHook({ prisma: world.prisma }));
  registerRoutes(app);
  await app.ready();
  return app;
}

describe('collaborator-acting-hook (with collaborator-access-service)', () => {
  let app;
  let world;

  const setup = async (options = {}) => {
    world = seedCollaboratorWorld(options);
    app = await buildApp(world);
  };
  const collaborationId = () => world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID })?.id;
  const send = ({ method = 'GET', url = '/trainer/students', userId = COLLABORATOR_USER_ID, collaboration, payload } = {}) =>
    app.inject({
      method,
      url,
      payload,
      headers: {
        [TEST_USER_HEADER]: userId,
        ...(collaboration === undefined ? {} : { [COLLABORATION_HEADER]: collaboration }),
      },
    });
  const acting = (options = {}) => send({ collaboration: collaborationId(), ...options });
  const actionRows = () => world.rows('collaboratorActivity', { kind: ACTION });

  const expectRefusal = (res, messageCode, details) => {
    expect(res.statusCode).toBe(FORBIDDEN);
    expect(res.json()).toMatchObject({ error: expect.any(String), messageCode, message: expect.any(String) });
    expect(res.json()).toHaveProperty('details');
    if (details) expect(res.json().details).toEqual(details);
  };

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

  describe('without the x-teufit-collaboration header', () => {
    it("should leave the owner's own request untouched", async () => {
      await setup({ collaborations: [collaborationRow()] });

      const res = await send({ userId: OWNER_USER_ID });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ user: AUTHENTICATED_USERS[OWNER_USER_ID], actor: null });
    });

    it("should leave the collaborator's own request untouched (own profile)", async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith() })] });

      const res = await send({ url: '/trainer/platform-plan' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ user: AUTHENTICATED_USERS[COLLABORATOR_USER_ID], actor: null });
    });

    it('should store no activity for a write', async () => {
      await setup({ collaborations: [collaborationRow()] });

      await send({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/notes`, payload: {} });
      await settle();

      expect(world.rows('collaboratorActivity')).toEqual([]);
    });
  });

  describe('with an active collaboration allowed on the route', () => {
    it("should run the request as the owner: request.user is the owner's id, email, roles and status", async () => {
      await setup({ collaborations: [collaborationRow()] });

      const res = await acting();

      expect(res.statusCode).toBe(200);
      expect(res.json().user).toMatchObject({ id: OWNER_USER_ID, email: OWNER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    });

    it('should keep the real person in request.actor', async () => {
      await setup({ collaborations: [collaborationRow()] });

      const res = await acting();

      expect(res.json().actor).toMatchObject({ id: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL });
    });

    it('should let a BETA owner be acted for', async () => {
      await setup({ ownerTier: BETA, collaborations: [collaborationRow()] });

      const res = await acting();

      expect(res.statusCode).toBe(200);
    });
  });

  describe('membership (403 collaborator.accessDenied)', () => {
    it.each([PENDING, DECLINED, EXPIRED, REVOKED, REMOVED, LEFT])('should refuse a %s collaboration', async (status) => {
      await setup({ collaborations: [collaborationRow({ status, collaboratorUserId: COLLABORATOR_USER_ID })] });

      expectRefusal(await acting(), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it("should refuse another user's collaboration", async () => {
      await setup({ collaborations: [collaborationRow()] });

      expectRefusal(await acting({ userId: STRANGER_USER_ID }), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it('should refuse an unknown collaboration id', async () => {
      await setup({ collaborations: [collaborationRow()] });

      expectRefusal(await send({ collaboration: UNKNOWN_ID }), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it('should refuse a malformed collaboration id with 403, never a 500', async () => {
      await setup({ collaborations: [collaborationRow()] });

      expectRefusal(await send({ collaboration: 'not-a-uuid' }), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it('should check the membership before the route tag', async () => {
      await setup({ collaborations: [collaborationRow()] });

      expectRefusal(await acting({ userId: STRANGER_USER_ID, url: '/trainer/platform-plan' }), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it('should store no activity for a refused membership', async () => {
      await setup({ collaborations: [collaborationRow({ status: REMOVED })] });

      await acting({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/notes`, payload: {} });
      await settle();

      expect(world.rows('collaboratorActivity')).toEqual([]);
    });
  });

  describe("owner's plan (403 collaborator.ownerPlanInactive)", () => {
    it.each([FREE, STARTER, PRO, PLATINUM])('should refuse acting for an owner who dropped to %s', async (tier) => {
      await setup({ ownerTier: tier, collaborations: [collaborationRow()] });

      expectRefusal(await acting(), CollaboratorMessageCode.OWNER_PLAN_INACTIVE);
    });

    it('should refuse acting for an owner without a subscription', async () => {
      await setup({ ownerTier: null, collaborations: [collaborationRow()] });

      expectRefusal(await acting(), CollaboratorMessageCode.OWNER_PLAN_INACTIVE);
    });

    it('should check the plan before the route tag', async () => {
      await setup({ ownerTier: FREE, collaborations: [collaborationRow()] });

      expectRefusal(await acting({ url: '/trainer/platform-plan' }), CollaboratorMessageCode.OWNER_PLAN_INACTIVE);
    });
  });

  describe('routes without collaboratorArea (403 collaborator.routeNotAllowed)', () => {
    it.each([
      ['GET', '/trainer/platform-plan'],
      ['PUT', '/trainer/branding'],
    ])('should refuse %s %s whatever the permissions', async (method, url) => {
      await setup({ collaborations: [collaborationRow({ permissions: allEditPermissions() })] });

      expectRefusal(await acting({ method, url, payload: method === 'GET' ? undefined : {} }), CollaboratorMessageCode.ROUTE_NOT_ALLOWED);
    });
  });

  describe('levels (403 collaborator.permissionDenied with details { area, required })', () => {
    it('should refuse a GET on an area with none, requiring view', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [LIBRARY]: EDIT }) })] });

      expectRefusal(await acting(), CollaboratorMessageCode.PERMISSION_DENIED, { area: STUDENTS, required: VIEW });
    });

    it.each([
      ['POST', `/trainer/students/${STUDENT_ID}/notes`],
      ['PATCH', `/trainer/students/${STUDENT_ID}`],
      ['PUT', `/trainer/students/${STUDENT_ID}/goals`],
    ])('should refuse %s on a view-only area, requiring edit', async (method, url) => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW }) })] });

      expectRefusal(await acting({ method, url, payload: {} }), CollaboratorMessageCode.PERMISSION_DENIED, { area: STUDENTS, required: EDIT });
    });

    it('should refuse DELETE on a view-only area, requiring edit', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [LIBRARY]: VIEW }) })] });

      expectRefusal(
        await acting({ method: 'DELETE', url: `/trainer/exercise-templates/${EXERCISE_TEMPLATE_ID}` }),
        CollaboratorMessageCode.PERMISSION_DENIED,
        { area: LIBRARY, required: EDIT },
      );
    });

    it('should let edit write', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      const res = await acting({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/notes`, payload: {} });

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(CREATED_BODY);
    });

    it('should let edit read', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      expect((await acting()).statusCode).toBe(200);
    });

    it('should require edit on a GET whose route sets collaboratorLevel: edit', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW }) })] });

      expectRefusal(await acting({ url: `/trainer/students/${STUDENT_ID}/report` }), CollaboratorMessageCode.PERMISSION_DENIED, {
        area: STUDENTS,
        required: EDIT,
      });
    });

    it('should let the ai area be used with edit ("usar")', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [CollaboratorArea.ANAMNESES]: VIEW }) })] });

      expect((await acting({ url: '/trainer/ai/conversations' })).statusCode).toBe(200);
    });

    it('should refuse the ai area with none', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT, [AI]: NONE }) })] });

      expectRefusal(await acting({ url: '/trainer/ai/conversations' }), CollaboratorMessageCode.PERMISSION_DENIED, { area: AI, required: VIEW });
    });
  });

  describe('alsoAllowedBy (library pickers of the routine builder)', () => {
    it('should let a library GET through with students: edit and library: none', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      const res = await acting({ url: '/trainer/exercise-templates' });

      expect(res.statusCode).toBe(200);
      expect(res.json().user.id).toBe(OWNER_USER_ID);
    });

    it('should refuse that library GET with students: view, naming the library area', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW }) })] });

      expectRefusal(await acting({ url: '/trainer/exercise-templates' }), CollaboratorMessageCode.PERMISSION_DENIED, {
        area: LIBRARY,
        required: VIEW,
      });
    });

    it('should refuse a library write with students: edit and library: none', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      expectRefusal(await acting({ method: 'POST', url: '/trainer/exercise-templates', payload: {} }), CollaboratorMessageCode.PERMISSION_DENIED, {
        area: LIBRARY,
        required: EDIT,
      });
    });
  });

  describe('lastActiveAt (touched at most every 5 minutes)', () => {
    const lastActiveAt = () => world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).lastActiveAt;

    it('should set lastActiveAt on the first acting request', async () => {
      await setup({ collaborations: [collaborationRow({ lastActiveAt: null })] });

      await acting();
      await settle();

      expect(lastActiveAt()).toEqual(NOW);
    });

    it('should not touch lastActiveAt again within 5 minutes', async () => {
      const recent = new Date(NOW.getTime() - 2 * MINUTE_MS);
      await setup({ collaborations: [collaborationRow({ lastActiveAt: recent })] });

      await acting();
      await settle();

      expect(lastActiveAt()).toEqual(recent);
    });

    it('should touch lastActiveAt once 5 minutes passed', async () => {
      await setup({ collaborations: [collaborationRow({ lastActiveAt: new Date(NOW.getTime() - 6 * MINUTE_MS) })] });

      await acting();
      await settle();

      expect(lastActiveAt()).toEqual(NOW);
    });
  });

  describe('activity log of acting writes', () => {
    it('should store one action row for a successful write, with the route pattern, params and student', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      await acting({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/notes`, payload: {} });
      await settle();

      expect(actionRows()).toEqual([
        expect.objectContaining({
          collaborationId: collaborationId(),
          ownerTrainerId: OWNER_TRAINER_ID,
          actorUserId: COLLABORATOR_USER_ID,
          kind: ACTION,
          area: STUDENTS,
          verb: CREATE,
          routePattern: '/trainer/students/:studentId/notes',
          params: { studentId: STUDENT_ID },
          studentId: STUDENT_ID,
          statusCode: 201,
        }),
      ]);
    });

    it.each([
      ['PATCH', UPDATE],
      ['PUT', UPDATE],
    ])('should store %s as verb %s', async (method, verb) => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });
      const url = method === 'PUT' ? `/trainer/students/${STUDENT_ID}/goals` : `/trainer/students/${STUDENT_ID}`;

      await acting({ method, url, payload: {} });
      await settle();

      expect(actionRows()).toEqual([expect.objectContaining({ verb, statusCode: 200 })]);
    });

    it('should store DELETE as verb delete with no student when the route names none', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [LIBRARY]: EDIT }) })] });

      await acting({ method: 'DELETE', url: `/trainer/exercise-templates/${EXERCISE_TEMPLATE_ID}` });
      await settle();

      expect(actionRows()).toEqual([
        expect.objectContaining({
          area: LIBRARY,
          verb: DELETE,
          routePattern: '/trainer/exercise-templates/:id',
          params: { id: EXERCISE_TEMPLATE_ID },
          studentId: null,
          statusCode: 204,
        }),
      ]);
    });

    it('should store nothing for a GET', async () => {
      await setup({ collaborations: [collaborationRow()] });

      await acting();
      await settle();

      expect(world.rows('collaboratorActivity')).toEqual([]);
    });

    it('should store nothing for a write that failed for another reason (4xx not a collaborator denial)', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      await acting({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/conflict`, payload: {} });
      await settle();

      expect(actionRows()).toEqual([]);
    });

    it('should store a denied write (permissionDenied) with its 403 status', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] });

      await acting({ method: 'POST', url: '/trainer/exercise-templates', payload: {} });
      await settle();

      expect(actionRows()).toEqual([
        expect.objectContaining({ area: LIBRARY, verb: CREATE, routePattern: '/trainer/exercise-templates', statusCode: FORBIDDEN, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should store a denied write on a route without area (routeNotAllowed) with its 403 status', async () => {
      await setup({ collaborations: [collaborationRow({ permissions: allEditPermissions() })] });

      await acting({ method: 'PUT', url: '/trainer/branding', payload: {} });
      await settle();

      expect(actionRows()).toEqual([
        expect.objectContaining({ verb: UPDATE, routePattern: '/trainer/branding', statusCode: FORBIDDEN, collaborationId: collaborationId() }),
      ]);
    });

    it('should answer the write unchanged when storing the activity fails', async () => {
      await setup({
        collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })],
        failingWrites: ['collaboratorActivity'],
      });

      const res = await acting({ method: 'POST', url: `/trainer/students/${STUDENT_ID}/notes`, payload: {} });
      await settle();

      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual(CREATED_BODY);
    });
  });

  it('should treat DIAMOND as an owner plan that allows acting', async () => {
    await setup({ ownerTier: DIAMOND, collaborations: [collaborationRow({ status: ACTIVE })] });

    expect((await acting()).statusCode).toBe(200);
  });
});
