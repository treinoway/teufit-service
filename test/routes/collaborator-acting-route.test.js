import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/services/trainer-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listStudents: vi.fn(),
  unlinkStudent: vi.fn(),
}));
vi.mock('../../src/services/exercise-template-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getExerciseTemplatesByTrainer: vi.fn(),
  createExerciseTemplate: vi.fn(),
}));
vi.mock('../../src/services/training-template-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrainingTemplatesByTrainer: vi.fn(),
}));

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { listStudents, unlinkStudent } from '../../src/services/trainer-service.js';
import { getExerciseTemplatesByTrainer, createExerciseTemplate } from '../../src/services/exercise-template-service.js';
import { getTrainingTemplatesByTrainer } from '../../src/services/training-template-service.js';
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
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_TRAINER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  STRANGER_EMAIL,
  STUDENT_ID,
  allEditPermissions,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { FREE, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { PENDING, REMOVED, LEFT } = CollaborationStatus;
const { STUDENTS, LIBRARY } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const FORBIDDEN = 403;
const EMPTY_PAGE = { data: [], total: 0, page: 1, limit: 20 };
const WEB_ORIGIN = 'https://app.teufit.example';
const WEB_ORIGIN_HEADERS = 'authorization,content-type,x-teufit-collaboration';

describe('acting as a collaborator through the real app (x-teufit-collaboration)', () => {
  let app;

  const tokenFor = (userId, email, roles) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const collaboratorAuth = () => ({ authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}` });
  const ownerAuth = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER])}` });
  const collaborationId = () => state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
  const acting = (method, url, { payload, auth = collaboratorAuth(), id = collaborationId() } = {}) =>
    app.inject({ method, url, payload, headers: { ...auth, [COLLABORATION_HEADER]: id } });
  const seed = (options = {}) => {
    state.world = seedCollaboratorWorld({ collaboratorIsTrainer: true, ...options });
  };

  const expectRefusal = (res, messageCode, details) => {
    expect(res.statusCode).toBe(FORBIDDEN);
    expect(res.json()).toMatchObject({ error: expect.any(String), messageCode, message: expect.any(String) });
    expect(res.json()).toHaveProperty('details');
    if (details) expect(res.json().details).toEqual(details);
  };

  beforeAll(async () => {
    vi.stubEnv('CORS_EXTRA_ORIGINS', WEB_ORIGIN);
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    listStudents.mockResolvedValue([]);
    unlinkStudent.mockResolvedValue(undefined);
    getExerciseTemplatesByTrainer.mockResolvedValue(EMPTY_PAGE);
    getTrainingTemplatesByTrainer.mockResolvedValue(EMPTY_PAGE);
    createExerciseTemplate.mockResolvedValue({});
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
  });

  describe('students: view', () => {
    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW }) })] }));

    it("should answer GET /trainer/students with the owner's students, even for a collaborator without the trainer role", async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/trainer/students',
        headers: { authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}`, [COLLABORATION_HEADER]: collaborationId() },
      });

      expect(res.statusCode).toBe(200);
      expect(listStudents).toHaveBeenCalledWith(expect.objectContaining({ trainerId: OWNER_TRAINER_ID }));
    });

    it('should refuse POST /trainer/students with 403 collaborator.permissionDenied { area: students, required: edit }', async () => {
      const res = await acting('POST', '/trainer/students', { payload: { email: 'aluno.novo@example.com' } });

      expectRefusal(res, CollaboratorMessageCode.PERMISSION_DENIED, { area: STUDENTS, required: EDIT });
    });
  });

  describe('students: edit, library: none (routine builder pickers)', () => {
    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT, [LIBRARY]: NONE }) })] }));

    it.each([
      ['/trainer/exercise-templates', () => getExerciseTemplatesByTrainer],
      ['/trainer/training-templates', () => getTrainingTemplatesByTrainer],
    ])("should answer GET %s from the owner's library", async (url, service) => {
      const res = await acting('GET', url);

      expect(res.statusCode).toBe(200);
      expect(service()).toHaveBeenCalledWith(OWNER_USER_ID, expect.anything());
    });

    it('should refuse a library write with 403 collaborator.permissionDenied { area: library, required: edit }', async () => {
      const res = await acting('POST', '/trainer/exercise-templates', { payload: { name: 'Supino', type: 'strength' } });

      expectRefusal(res, CollaboratorMessageCode.PERMISSION_DENIED, { area: LIBRARY, required: EDIT });
      expect(createExerciseTemplate).not.toHaveBeenCalled();
    });
  });

  describe('an area with none', () => {
    it('should refuse its GET with 403 collaborator.permissionDenied', async () => {
      seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [LIBRARY]: EDIT }) })] });

      expectRefusal(await acting('GET', '/trainer/students'), CollaboratorMessageCode.PERMISSION_DENIED, { area: STUDENTS, required: VIEW });
      expect(listStudents).not.toHaveBeenCalled();
    });
  });

  describe('never-delegable routes (403 collaborator.routeNotAllowed with edit everywhere)', () => {
    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: allEditPermissions() })] }));

    it.each([
      ['GET', '/trainer/platform-plan', undefined],
      ['POST', '/trainer/platform-plan/cancel', {}],
      ['PUT', '/trainer/branding', {}],
      ['GET', '/trainer/collaborators', undefined],
      ['PATCH', '/trainer', {}],
      ['PATCH', '/me/profile', {}],
      ['POST', '/trainer/feedback', { message: 'Feedback' }],
      ['GET', '/nutritionist/patients', undefined],
    ])('should refuse %s %s', async (method, url, payload) => {
      expectRefusal(await acting(method, url, { payload }), CollaboratorMessageCode.ROUTE_NOT_ALLOWED);
    });
  });

  describe('membership and owner plan', () => {
    it.each([PENDING, REMOVED, LEFT])('should refuse a %s collaboration with 403 collaborator.accessDenied', async (status) => {
      seed({ collaborations: [collaborationRow({ status, collaboratorUserId: COLLABORATOR_USER_ID })] });

      expectRefusal(await acting('GET', '/trainer/students'), CollaboratorMessageCode.ACCESS_DENIED);
      expect(listStudents).not.toHaveBeenCalled();
    });

    it("should refuse another user's collaboration with 403 collaborator.accessDenied", async () => {
      seed({ collaborations: [collaborationRow()] });

      const res = await acting('GET', '/trainer/students', { auth: { authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL, [])}` } });

      expectRefusal(res, CollaboratorMessageCode.ACCESS_DENIED);
    });

    it.each([FREE, PRO])('should refuse acting for an owner on %s with 403 collaborator.ownerPlanInactive', async (tier) => {
      seed({ ownerTier: tier, collaborations: [collaborationRow()] });

      expectRefusal(await acting('GET', '/trainer/students'), CollaboratorMessageCode.OWNER_PLAN_INACTIVE);
    });
  });

  describe('requests without the header behave exactly as today', () => {
    beforeEach(() => seed({ ownerTier: DIAMOND, collaborations: [collaborationRow()] }));

    it("should list the collaborator's own students on their own trainer profile", async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/trainer/students',
        headers: { authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [Roles.TRAINER])}` },
      });

      expect(res.statusCode).toBe(200);
      expect(listStudents).toHaveBeenCalledWith(expect.objectContaining({ trainerId: COLLABORATOR_TRAINER_ID }));
    });

    it("should list the owner's students to the owner", async () => {
      const res = await app.inject({ method: 'GET', url: '/trainer/students', headers: ownerAuth() });

      expect(res.statusCode).toBe(200);
      expect(listStudents).toHaveBeenCalledWith(expect.objectContaining({ trainerId: OWNER_TRAINER_ID }));
    });
  });

  describe('changes by the owner or the collaborator apply to the next acting request', () => {
    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW }) })] }));

    it('should use the new permissions right after PATCH /trainer/collaborators/:id', async () => {
      const id = collaborationId();
      await app.inject({ method: 'PATCH', url: `/trainer/collaborators/${id}`, headers: ownerAuth(), payload: { permissions: { [LIBRARY]: VIEW } } });

      expectRefusal(await acting('GET', '/trainer/students'), CollaboratorMessageCode.PERMISSION_DENIED, { area: STUDENTS, required: VIEW });
    });

    it('should refuse acting right after the owner removed the collaborator', async () => {
      const id = collaborationId();
      await app.inject({ method: 'DELETE', url: `/trainer/collaborators/${id}`, headers: ownerAuth() });

      expectRefusal(await acting('GET', '/trainer/students', { id }), CollaboratorMessageCode.ACCESS_DENIED);
    });

    it('should refuse acting right after the collaborator left', async () => {
      const id = collaborationId();
      await app.inject({ method: 'DELETE', url: `/my/collaborations/${id}`, headers: collaboratorAuth() });

      expectRefusal(await acting('GET', '/trainer/students', { id }), CollaboratorMessageCode.ACCESS_DENIED);
    });
  });

  describe('activity log', () => {
    const actionRows = () => state.world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.ACTION });

    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: EDIT }) })] }));

    it('should store a successful acting write with route pattern, params, student and status', async () => {
      const res = await acting('DELETE', `/trainer/students/${STUDENT_ID}`);
      await settle();

      expect(res.statusCode).toBe(204);
      expect(unlinkStudent).toHaveBeenCalledWith(expect.objectContaining({ trainerId: OWNER_TRAINER_ID, studentId: STUDENT_ID }));
      expect(actionRows()).toEqual([
        expect.objectContaining({
          collaborationId: collaborationId(),
          ownerTrainerId: OWNER_TRAINER_ID,
          actorUserId: COLLABORATOR_USER_ID,
          area: STUDENTS,
          verb: CollaboratorActivityVerb.DELETE,
          routePattern: '/trainer/students/:studentId',
          params: { studentId: STUDENT_ID },
          studentId: STUDENT_ID,
          statusCode: 204,
        }),
      ]);
    });

    it('should store nothing for an acting GET', async () => {
      await acting('GET', '/trainer/students');
      await settle();

      expect(state.world.rows('collaboratorActivity')).toEqual([]);
    });

    it('should store a denied acting write with its 403 status', async () => {
      await acting('POST', '/trainer/exercise-templates', { payload: { name: 'Supino', type: 'strength' } });
      await settle();

      expect(actionRows()).toEqual([
        expect.objectContaining({ area: LIBRARY, verb: CollaboratorActivityVerb.CREATE, statusCode: FORBIDDEN, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should store nothing for the owner working on their own account', async () => {
      await app.inject({ method: 'DELETE', url: `/trainer/students/${STUDENT_ID}`, headers: ownerAuth() });
      await settle();

      expect(state.world.rows('collaboratorActivity')).toEqual([]);
    });
  });

  it('should allow the x-teufit-collaboration header in a CORS preflight', async () => {
    seed();

    const res = await app.inject({
      method: 'OPTIONS',
      url: '/trainer/students',
      headers: {
        origin: WEB_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': WEB_ORIGIN_HEADERS,
      },
    });

    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain(COLLABORATION_HEADER);
  });
});
