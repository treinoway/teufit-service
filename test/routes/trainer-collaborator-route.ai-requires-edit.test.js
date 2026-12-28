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
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  OWNER_USER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  allEditPermissions,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { DIAMOND } = PLATFORM_PLAN_TIERS;
const { STUDENTS, LIBRARY, ANAMNESES, AI } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const BASE_URL = '/trainer/collaborators';
const AI_CONVERSATIONS_URL = '/trainer/ai/conversations';
const VALIDATION = { error: 'VALIDATION_ERROR', messageCode: 'validation.failed' };
const AI_FIELD = /(^|\.)ai$/;
const AI_EDIT_STUDENTS_VIEW = { [AI]: EDIT, [STUDENTS]: VIEW, [LIBRARY]: EDIT, [ANAMNESES]: VIEW };
const AI_EDIT_LIBRARY_VIEW = { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: VIEW, [ANAMNESES]: VIEW };
const AI_WITH_BOTH_EDITS = { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: VIEW };
const OK = 200;
const CREATED = 201;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;

describe('trainer-collaborator-route: ai: edit requires students: edit and library: edit', () => {
  let app;

  const tokenFor = (userId, email, roles) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const ownerHeaders = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER])}` });
  const invite = (permissions) => app.inject({ method: 'POST', url: BASE_URL, headers: ownerHeaders(), payload: { email: NEW_EMAIL, permissions } });
  const patch = (id, permissions) => app.inject({ method: 'PATCH', url: `${BASE_URL}/${id}`, headers: ownerHeaders(), payload: { permissions } });
  const seedActive = (permissions) => {
    state.world = seedCollaboratorWorld({
      ownerTier: DIAMOND,
      collaborations: [collaborationRow({ permissions: permissionsWith(permissions), expiresAt: new Date(NOW.getTime() + HOUR_MS) })],
    });
    return state.world.rows('trainerCollaboration')[0].id;
  };
  const expectAiValidation = (res) => {
    expect(res.statusCode).toBe(BAD_REQUEST);
    expect(res.json()).toMatchObject(VALIDATION);
    expect(res.json().details).toEqual(expect.arrayContaining([expect.objectContaining({ field: expect.stringMatching(AI_FIELD) })]));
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
  });

  afterEach(async () => {
    await settle();
    state.world = null;
    vi.useRealTimers();
  });

  describe(`POST ${BASE_URL}`, () => {
    it.each([
      ['students below edit', AI_EDIT_STUDENTS_VIEW],
      ['library below edit', AI_EDIT_LIBRARY_VIEW],
      ['ai alone', { [AI]: EDIT }],
    ])('should answer 400 validation.failed naming ai with %s, storing and sending nothing', async (_label, permissions) => {
      state.world = seedCollaboratorWorld({ ownerTier: DIAMOND });

      const res = await invite(permissions);

      expectAiValidation(res);
      expect(state.world.rows('trainerCollaboration')).toEqual([]);
      expect(state.world.rows('collaboratorActivity')).toEqual([]);
      expect(state.sendInvite).not.toHaveBeenCalled();
    });

    it('should answer 201 with ai: edit, students: edit and library: edit', async () => {
      state.world = seedCollaboratorWorld({ ownerTier: DIAMOND });

      const res = await invite(AI_WITH_BOTH_EDITS);

      expect(res.statusCode).toBe(CREATED);
      expect(res.json().permissions).toEqual(permissionsWith(AI_WITH_BOTH_EDITS));
    });
  });

  describe(`PATCH ${BASE_URL}/:id`, () => {
    it('should answer 400 validation.failed naming ai and keep the stored permissions', async () => {
      const id = seedActive({ [STUDENTS]: VIEW });

      const res = await patch(id, AI_EDIT_STUDENTS_VIEW);

      expectAiValidation(res);
      expect(state.world.row('trainerCollaboration', { id }).permissions).toEqual(permissionsWith({ [STUDENTS]: VIEW }));
      expect(state.world.rows('collaboratorActivity')).toEqual([]);
    });

    it('should answer 200 with ai: edit, students: edit and library: edit', async () => {
      const id = seedActive({ [STUDENTS]: VIEW });

      const res = await patch(id, AI_WITH_BOTH_EDITS);

      expect(res.statusCode).toBe(OK);
      expect(res.json().permissions).toEqual(permissionsWith(AI_WITH_BOTH_EDITS));
    });
  });

  describe('acting on an ai route with stored ai: edit but students or library below edit (legacy or raced data)', () => {
    const actingOnAi = () => {
      const collaborationId = state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
      return app.inject({
        method: 'GET',
        url: AI_CONVERSATIONS_URL,
        headers: {
          authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}`,
          [COLLABORATION_HEADER]: collaborationId,
        },
      });
    };

    it.each([
      ['students below edit', AI_EDIT_STUDENTS_VIEW],
      ['library below edit', AI_EDIT_LIBRARY_VIEW],
      ['ai alone', { [AI]: EDIT }],
    ])('should answer 403 collaborator.permissionDenied { area: ai, required: edit } with %s', async (_label, permissions) => {
      seedActive(permissions);

      const res = await actingOnAi();

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
        message: expect.any(String),
        details: { area: AI, required: EDIT },
      });
    });

    it('should let the collaborator use iArnold with ai, students and library on edit', async () => {
      seedActive(allEditPermissions());

      const res = await actingOnAi();

      expect(res.statusCode).toBe(OK);
    });
  });
});
