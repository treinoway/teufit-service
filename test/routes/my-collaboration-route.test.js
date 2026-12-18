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
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATOR_CAP,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  OWNER_USER_ID,
  OWNER_EMAIL,
  OWNER_NAME,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  STRANGER_EMAIL,
  UNKNOWN_ID,
  collaborationRow,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, DECLINED, LEFT } = CollaborationStatus;
const STUDENTS_EDIT = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.EDIT });
const MY_URL = '/my/collaborations';
const DIAMOND_AI_TRAINER_CAP = 1000;

describe('my-collaboration-route (collaborator side)', () => {
  let app;

  const tokenFor = (userId, email, roles = []) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const collaboratorHeaders = () => ({ authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL)}` });
  const call = (method, url, { headers = collaboratorHeaders(), payload } = {}) => app.inject({ method, url, headers, payload });
  const ownerInvites = async (email = COLLABORATOR_EMAIL) => {
    const res = await call('POST', '/trainer/collaborators', {
      headers: { authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER])}` },
      payload: { email, permissions: STUDENTS_EDIT },
    });
    return { id: res.json().id, token: inviteTokenFrom(state.sendInvite) };
  };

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

  describe(`GET ${MY_URL}`, () => {
    it('should answer 401 without authentication', async () => {
      expect((await call('GET', MY_URL, { headers: {} })).statusCode).toBe(401);
    });

    it('should answer the active collaborations with owner, permissions and owner plan, to a user without any role', async () => {
      state.world = seedCollaboratorWorld({ ownerTier: DIAMOND, collaborations: [collaborationRow({ permissions: STUDENTS_EDIT })] });

      const res = await call('GET', MY_URL);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        items: [
          expect.objectContaining({
            id: expect.any(String),
            status: ACTIVE,
            owner: expect.objectContaining({ name: OWNER_NAME, avatarUrl: null }),
            permissions: STUDENTS_EDIT,
            ownerPlanActive: true,
            ownerPlan: expect.objectContaining({
              tier: DIAMOND,
              limits: expect.objectContaining({ studentCap: null, aiActionsTrainerCap: DIAMOND_AI_TRAINER_CAP, collaboratorCap: COLLABORATOR_CAP }),
            }),
          }),
        ],
        invites: [],
      });
    });

    it('should answer the pending invites of the verified email', async () => {
      const { id } = await ownerInvites();

      const res = await call('GET', MY_URL);

      expect(res.json().invites).toEqual([expect.objectContaining({ id, owner: expect.objectContaining({ name: OWNER_NAME }) })]);
    });
  });

  describe(`POST ${MY_URL}/accept`, () => {
    it('should answer 200 and make the collaboration ACTIVE for the invited, verified user', async () => {
      const { id, token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/accept`, { payload: { token } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: ACTIVE });
      expect(state.world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID });
    });

    it('should answer 403 collaborator.invite.emailMismatch to another account', async () => {
      const { token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/accept`, {
        headers: { authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL)}` },
        payload: { token },
      });

      expectError(res, 403, CollaboratorMessageCode.INVITE_EMAIL_MISMATCH);
    });

    it('should answer 200 and make the collaboration ACTIVE for the invited but unverified account, leaving its email unverified', async () => {
      state.world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/accept`, { payload: { token } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: ACTIVE });
      expect(state.world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID });
      expect(state.world.rows('account', { userId: COLLABORATOR_USER_ID })).toEqual([expect.objectContaining({ verifiedAt: null })]);
    });

    it('should answer 403 collaborator.invite.emailMismatch to an unverified account whose email is not the invited one', async () => {
      state.world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await ownerInvites(STRANGER_EMAIL);

      expectError(await call('POST', `${MY_URL}/accept`, { payload: { token } }), 403, CollaboratorMessageCode.INVITE_EMAIL_MISMATCH);
      expect(state.world.row('trainerCollaboration', { id }).collaboratorUserId).toBeNull();
    });

    it('should answer 409 collaborator.invite.notPending when accepted twice', async () => {
      const { token } = await ownerInvites();
      await call('POST', `${MY_URL}/accept`, { payload: { token } });

      expectError(await call('POST', `${MY_URL}/accept`, { payload: { token } }), 409, CollaboratorMessageCode.INVITE_NOT_PENDING);
    });

    it('should answer 400 validation.failed without a token', async () => {
      const res = await call('POST', `${MY_URL}/accept`, { payload: {} });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
    });
  });

  describe(`POST ${MY_URL}/decline`, () => {
    it('should answer 200 and make the invite DECLINED for the invited, verified user', async () => {
      const { id, token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/decline`, { payload: { token } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: DECLINED });
      expect(state.world.row('trainerCollaboration', { id })).toMatchObject({ status: DECLINED, collaboratorUserId: null });
    });

    it('should answer 403 collaborator.invite.emailMismatch to another account', async () => {
      const { token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/decline`, {
        headers: { authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL)}` },
        payload: { token },
      });

      expectError(res, 403, CollaboratorMessageCode.INVITE_EMAIL_MISMATCH);
    });

    it('should answer 200 and make the invite DECLINED for the invited but unverified account', async () => {
      state.world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/decline`, { payload: { token } });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ id, status: DECLINED });
    });

    it('should answer 404 collaborator.invite.notFound for an unknown token', async () => {
      expectError(await call('POST', `${MY_URL}/decline`, { payload: { token: 'never-issued-token' } }), 404, CollaboratorMessageCode.INVITE_NOT_FOUND);
    });

    it('should answer 409 collaborator.invite.notPending after the invite was accepted', async () => {
      const { token } = await ownerInvites();
      await call('POST', `${MY_URL}/accept`, { payload: { token } });

      expectError(await call('POST', `${MY_URL}/decline`, { payload: { token } }), 409, CollaboratorMessageCode.INVITE_NOT_PENDING);
    });

    it('should answer 401 without authentication', async () => {
      const { token } = await ownerInvites();

      expect((await call('POST', `${MY_URL}/decline`, { headers: {}, payload: { token } })).statusCode).toBe(401);
    });

    it('should answer 400 validation.failed without a token', async () => {
      const res = await call('POST', `${MY_URL}/decline`, { payload: {} });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
    });
  });

  describe(`POST ${MY_URL}/:id/accept and /:id/decline`, () => {
    it('should accept a pending invite by id', async () => {
      const { id } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/${id}/accept`, { payload: {} });

      expect(res.statusCode).toBe(200);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(ACTIVE);
    });

    it('should decline a pending invite by id', async () => {
      const { id } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/${id}/decline`, { payload: {} });

      expect(res.statusCode).toBe(200);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(DECLINED);
    });

    it.each(['accept', 'decline'])('should answer 403 collaborator.invite.emailMismatch to /:id/%s from another account', async (action) => {
      const { id } = await ownerInvites();

      const res = await call('POST', `${MY_URL}/${id}/${action}`, {
        headers: { authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL)}` },
        payload: {},
      });

      expectError(res, 403, CollaboratorMessageCode.INVITE_EMAIL_MISMATCH);
      expect(state.world.row('trainerCollaboration', { id }).collaboratorUserId).toBeNull();
    });

    it.each(['accept', 'decline'])('should answer 403 collaborator.invite.emailNotVerified to /:id/%s from the invited but unverified account', async (action) => {
      state.world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id } = await ownerInvites();

      expectError(await call('POST', `${MY_URL}/${id}/${action}`, { payload: {} }), 403, CollaboratorMessageCode.INVITE_EMAIL_NOT_VERIFIED);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(CollaborationStatus.PENDING);
    });

    it('should answer 404 collaborator.invite.notFound for an unknown id', async () => {
      expectError(await call('POST', `${MY_URL}/${UNKNOWN_ID}/accept`, { payload: {} }), 404, CollaboratorMessageCode.INVITE_NOT_FOUND);
    });

    it.each(['accept', 'decline'])('should answer 400 validation.failed to /%s with an id that is not a uuid', async (action) => {
      const res = await call('POST', `${MY_URL}/not-a-uuid/${action}`, { payload: {} });

      expect(res.statusCode).toBe(400);
    });
  });

  describe(`DELETE ${MY_URL}/:id`, () => {
    it('should leave the collaboration (LEFT)', async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const { id } = state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID });

      const res = await call('DELETE', `${MY_URL}/${id}`);

      expect([200, 204]).toContain(res.statusCode);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(LEFT);
    });

    it("should answer 404 collaborator.notFound for someone else's collaboration", async () => {
      state.world = seedCollaboratorWorld({ collaborations: [collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID })] });
      const { id } = state.world.row('trainerCollaboration', {});

      const res = await call('DELETE', `${MY_URL}/${id}`, { headers: { authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL)}` } });

      expectError(res, 404, CollaboratorMessageCode.NOT_FOUND);
      expect(state.world.row('trainerCollaboration', { id }).status).toBe(ACTIVE);
    });
  });
});
