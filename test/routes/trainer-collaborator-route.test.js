import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from, and of the invite email double.
const state = vi.hoisted(() => ({ world: null, sendInvite: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/config/email-handler.js', async (importOriginal) => {
  const original = (await importOriginal()).default;
  return {
    default: new Proxy(original, {
      get: (target, property) => (property === 'sendCollaboratorInviteEmail' ? (...args) => state.sendInvite(...args) : target[property]),
    }),
  };
});

import { setupApp } from '../helpers/setup-app.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  COLLABORATION_HEADER,
  COLLABORATOR_CAP,
  COLLABORATOR_INVITE_TTL_MS,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  HOUR_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  OTHER_OWNER_USER_ID,
  OTHER_OWNER_EMAIL,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  allEditPermissions,
  collaborationRow,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { FREE, DIAMOND } = PLATFORM_PLAN_TIERS;
const { PENDING, ACTIVE, REVOKED, REMOVED } = CollaborationStatus;
const { STUDENTS, AI } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const BASE_URL = '/trainer/collaborators';
const STUDENTS_VIEW = permissionsWith({ [STUDENTS]: VIEW });
const VALIDATION = { error: 'VALIDATION_ERROR', messageCode: 'validation.failed' };

describe('trainer-collaborator-route (owner manages collaborators)', () => {
  let app;

  const tokenFor = (userId, email, roles = [Roles.TRAINER]) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const ownerHeaders = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL)}` });
  const call = (method, url, { headers = ownerHeaders(), payload } = {}) => app.inject({ method, url, headers, payload });
  const invite = (payload = { email: NEW_EMAIL, permissions: STUDENTS_VIEW }, options = {}) => call('POST', BASE_URL, { payload, ...options });
  const onlyCollaborationId = () => state.world.row('trainerCollaboration', { ownerTrainerId: OWNER_TRAINER_ID }).id;

  const expectError = (res, httpStatus, messageCode) => {
    expect(res.statusCode).toBe(httpStatus);
    expect(res.json()).toMatchObject({ error: expect.any(String), messageCode, message: expect.any(String) });
    expect(res.json()).toHaveProperty('details');
  };

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    state.sendInvite = vi.fn().mockResolvedValue({ data: { id: 'email-id' } });
    state.world = seedCollaboratorWorld();
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
  });

  describe(`POST ${BASE_URL}`, () => {
    it('should answer 401 without authentication', async () => {
      const res = await invite(undefined, { headers: {} });

      expect(res.statusCode).toBe(401);
    });

    it('should answer 201 with the PENDING collaboration and send the invite email', async () => {
      const res = await invite();

      expect(res.statusCode).toBe(201);
      expect(res.json()).toMatchObject({ id: expect.any(String), email: NEW_EMAIL, status: PENDING, permissions: STUDENTS_VIEW });
      expect(state.sendInvite).toHaveBeenCalledTimes(1);
      expect(inviteTokenFrom(state.sendInvite)).toEqual(expect.any(String));
    });

    it('should answer 403 collaborator.planRequired to a FREE owner, translated to pt-BR', async () => {
      state.world = seedCollaboratorWorld({ ownerTier: FREE });

      const res = await invite();

      expectError(res, 403, CollaboratorMessageCode.PLAN_REQUIRED);
      expect(res.json().message).toBe(ptBR.errors[CollaboratorMessageCode.PLAN_REQUIRED]);
    });

    it('should answer 409 collaborator.limitReached at the cap', async () => {
      state.world = seedCollaboratorWorld({
        collaborations: Array.from({ length: COLLABORATOR_CAP }, (_unused, index) =>
          collaborationRow({ email: `team-${index}@example.com`, collaboratorUserId: null, status: PENDING, expiresAt: new Date(NOW.getTime() + HOUR_MS) }),
        ),
      });

      expectError(await invite(), 409, CollaboratorMessageCode.LIMIT_REACHED);
    });

    it('should answer 409 collaborator.invite.alreadyExists for an email already active', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });

      expectError(await invite({ email: COLLABORATOR_EMAIL, permissions: STUDENTS_VIEW }), 409, CollaboratorMessageCode.INVITE_ALREADY_EXISTS);
    });

    it("should answer 422 collaborator.invite.selfInvite for the owner's own email", async () => {
      expectError(await invite({ email: OWNER_EMAIL, permissions: STUDENTS_VIEW }), 422, CollaboratorMessageCode.INVITE_SELF_INVITE);
    });

    it.each([
      ['an unknown area', { email: NEW_EMAIL, permissions: { settings: VIEW } }],
      ['an unknown level', { email: NEW_EMAIL, permissions: { [STUDENTS]: 'owner' } }],
      ['ai: view', { email: NEW_EMAIL, permissions: { [AI]: VIEW } }],
      ['a missing email', { permissions: STUDENTS_VIEW }],
      ['an invalid email', { email: 'not-an-email', permissions: STUDENTS_VIEW }],
    ])('should answer 400 validation.failed for %s and store nothing', async (_label, payload) => {
      const res = await invite(payload);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject(VALIDATION);
      expect(state.world.rows('trainerCollaboration')).toEqual([]);
    });

    it('should default the missing areas to none', async () => {
      const aiWithItsRequiredAreas = { [AI]: EDIT, [STUDENTS]: EDIT, [CollaboratorArea.LIBRARY]: EDIT, [CollaboratorArea.ANAMNESES]: VIEW };
      const res = await invite({ email: NEW_EMAIL, permissions: aiWithItsRequiredAreas });

      expect(res.json().permissions).toEqual(permissionsWith(aiWithItsRequiredAreas));
    });
  });

  describe(`GET ${BASE_URL}`, () => {
    it("should answer 200 with the owner's collaborations only", async () => {
      state.world = seedCollaboratorWorld({
        collaborations: [collaborationRow(), collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID, email: 'foreign@example.com' })],
      });

      const res = await call('GET', BASE_URL);

      expect(res.statusCode).toBe(200);
      expect(res.json().items).toEqual([expect.objectContaining({ email: COLLABORATOR_EMAIL, status: ACTIVE, permissions: STUDENTS_VIEW })]);
    });
  });

  describe(`PATCH ${BASE_URL}/:id`, () => {
    it('should answer 200 with the new permissions and store them', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const id = onlyCollaborationId();

      const res = await call('PATCH', `${BASE_URL}/${id}`, { payload: { permissions: { [STUDENTS]: EDIT } } });

      expect(res.statusCode).toBe(200);
      expect(res.json().permissions).toEqual(permissionsWith({ [STUDENTS]: EDIT }));
      expect(state.world.row('trainerCollaboration', { id }).permissions).toEqual(permissionsWith({ [STUDENTS]: EDIT }));
    });

    it('should answer 400 validation.failed for ai: view', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });

      const res = await call('PATCH', `${BASE_URL}/${onlyCollaborationId()}`, { payload: { permissions: { [AI]: VIEW } } });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject(VALIDATION);
    });

    it("should answer 404 collaborator.notFound for another owner's collaboration", async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const otherOwner = { authorization: `Bearer ${tokenFor(OTHER_OWNER_USER_ID, OTHER_OWNER_EMAIL)}` };

      const res = await call('PATCH', `${BASE_URL}/${onlyCollaborationId()}`, { headers: otherOwner, payload: { permissions: { [STUDENTS]: EDIT } } });

      expectError(res, 404, CollaboratorMessageCode.NOT_FOUND);
    });
  });

  describe(`DELETE ${BASE_URL}/:id`, () => {
    it.each([
      [PENDING, REVOKED],
      [ACTIVE, REMOVED],
    ])('should turn a %s collaboration into %s', async (status, expected) => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status, expiresAt: new Date(NOW.getTime() + HOUR_MS) })] });
      const id = onlyCollaborationId();

      const res = await call('DELETE', `${BASE_URL}/${id}`);

      expect([200, 204]).toContain(res.statusCode);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(expected);
    });

    it("should answer 404 collaborator.notFound for another owner's collaboration", async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const otherOwner = { authorization: `Bearer ${tokenFor(OTHER_OWNER_USER_ID, OTHER_OWNER_EMAIL)}` };

      expectError(await call('DELETE', `${BASE_URL}/${onlyCollaborationId()}`, { headers: otherOwner }), 404, CollaboratorMessageCode.NOT_FOUND);
    });
  });

  describe(`POST ${BASE_URL}/:id/resend`, () => {
    const pendingSentAt = (lastSentAt) =>
      collaborationRow({
        status: PENDING,
        email: NEW_EMAIL,
        collaboratorUserId: null,
        invitedAt: lastSentAt,
        lastSentAt,
        expiresAt: new Date(lastSentAt.getTime() + COLLABORATOR_INVITE_TTL_MS),
      });

    it('should answer 200 and send the email again', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS))] });

      const res = await call('POST', `${BASE_URL}/${onlyCollaborationId()}/resend`);

      expect(res.statusCode).toBe(200);
      expect(state.sendInvite).toHaveBeenCalledTimes(1);
    });

    it('should answer 429 collaborator.invite.resendCooldown with details.retryAfterSeconds', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [pendingSentAt(new Date(NOW.getTime() - 10 * MINUTE_MS))] });

      const res = await call('POST', `${BASE_URL}/${onlyCollaborationId()}/resend`);

      expectError(res, 429, CollaboratorMessageCode.INVITE_RESEND_COOLDOWN);
      expect(res.json().details).toEqual({ retryAfterSeconds: 50 * 60 });
    });
  });

  describe(`GET ${BASE_URL}/:id/activity`, () => {
    const seedActivity = (count) => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const collaborationId = onlyCollaborationId();
      for (let index = 0; index < count; index += 1) {
        state.world.insert('collaboratorActivity', {
          collaborationId,
          ownerTrainerId: OWNER_TRAINER_ID,
          actorUserId: COLLABORATOR_USER_ID,
          kind: CollaboratorActivityKind.ACTION,
          area: STUDENTS,
          verb: 'update',
          routePattern: '/trainer/students/:studentId',
          params: {},
          statusCode: 200,
          createdAt: new Date(NOW.getTime() - (index + 1) * MINUTE_MS),
        });
      }
      return collaborationId;
    };

    it('should answer 200 { items, nextCursor } newest first with the localized label', async () => {
      const id = seedActivity(2);

      const res = await call('GET', `${BASE_URL}/${id}/activity`);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ nextCursor: null });
      expect(res.json().items).toHaveLength(2);
      expect(res.json().items[0]).toMatchObject({ kind: CollaboratorActivityKind.ACTION, area: STUDENTS, actionLabel: 'Alterou · Alunos' });
      expect(new Date(res.json().items[0].createdAt).getTime()).toBeGreaterThan(new Date(res.json().items[1].createdAt).getTime());
    });

    it('should page with limit and cursor', async () => {
      const id = seedActivity(3);

      const first = await call('GET', `${BASE_URL}/${id}/activity?limit=2`);
      const second = await call('GET', `${BASE_URL}/${id}/activity?limit=2&cursor=${encodeURIComponent(first.json().nextCursor)}`);

      expect(first.json().items).toHaveLength(2);
      expect(second.json()).toMatchObject({ nextCursor: null });
      expect(second.json().items).toHaveLength(1);
    });

    it('should answer 400 validation.failed for a limit above 50', async () => {
      const id = seedActivity(1);

      const res = await call('GET', `${BASE_URL}/${id}/activity?limit=${COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX + 1}`);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject(VALIDATION);
    });

    it("should answer 404 collaborator.notFound for another owner's collaboration", async () => {
      const id = seedActivity(1);
      const otherOwner = { authorization: `Bearer ${tokenFor(OTHER_OWNER_USER_ID, OTHER_OWNER_EMAIL)}` };

      expectError(await call('GET', `${BASE_URL}/${id}/activity`, { headers: otherOwner }), 404, CollaboratorMessageCode.NOT_FOUND);
    });
  });

  describe('a collaborator acting for the owner', () => {
    const actingHeaders = (collaborationId) => ({
      authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}`,
      [COLLABORATION_HEADER]: collaborationId,
    });

    beforeEach(() => {
      state.world = seedCollaboratorWorld({ ownerTier: DIAMOND, collaborations: [collaborationRow({ permissions: allEditPermissions() })] });
    });

    it.each([
      ['GET', BASE_URL],
      ['POST', BASE_URL],
      ['GET', `${BASE_URL}/:id/activity`],
      ['PATCH', `${BASE_URL}/:id`],
      ['DELETE', `${BASE_URL}/:id`],
    ])('should be refused %s %s with 403 collaborator.routeNotAllowed, even with edit everywhere', async (method, pattern) => {
      const id = onlyCollaborationId();
      const payload = method === 'POST' ? { email: NEW_EMAIL, permissions: STUDENTS_VIEW } : method === 'PATCH' ? { permissions: STUDENTS_VIEW } : undefined;

      const res = await call(method, pattern.replace(':id', id), { headers: actingHeaders(id), payload });

      expectError(res, 403, CollaboratorMessageCode.ROUTE_NOT_ALLOWED);
    });
  });
});
