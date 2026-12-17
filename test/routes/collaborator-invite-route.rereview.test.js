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
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATOR_INVITE_TTL_MS,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const PREVIEW_URL = '/collaborator-invites/preview';
const MY_URL = '/my/collaborations';
const STUDENTS_VIEW = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.VIEW });
const AFTER_TTL = new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS + MINUTE_MS);
const GONE = 410;

describe('collaborator-invite-route and my-collaboration-route re-review: an invite stored as EXPIRED answers 410', () => {
  let app;

  const bearer = (userId, email, roles) => ({ authorization: `Bearer ${app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE })}` });
  const collaboratorHeaders = () => bearer(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, []);
  const ownerInvites = async (email) => {
    await app.inject({
      method: 'POST',
      url: '/trainer/collaborators',
      headers: bearer(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER]),
      payload: { email, permissions: STUDENTS_VIEW },
    });
    return inviteTokenFrom(state.sendInvite);
  };
  const seedStoredExpiredInvite = async () => {
    const token = await ownerInvites(COLLABORATOR_EMAIL);
    const { id } = state.world.row('trainerCollaboration', { email: COLLABORATOR_EMAIL });
    vi.setSystemTime(AFTER_TTL);
    await ownerInvites(NEW_EMAIL);
    return { id, token };
  };
  const expectExpired = (res) => {
    expect(res.statusCode).toBe(GONE);
    expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: CollaboratorMessageCode.INVITE_EXPIRED, message: expect.any(String) });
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

  it('should store the first invite as EXPIRED when the owner invites again after the TTL', async () => {
    const { id } = await seedStoredExpiredInvite();

    expect(state.world.row('trainerCollaboration', { id }).status).toBe(CollaborationStatus.EXPIRED);
  });

  it('should answer GET /collaborator-invites/preview with 410 collaborator.invite.expired', async () => {
    const { token } = await seedStoredExpiredInvite();

    expectExpired(await app.inject({ method: 'GET', url: `${PREVIEW_URL}?token=${encodeURIComponent(token)}` }));
  });

  it.each([
    ['POST /my/collaborations/accept', ({ token }) => ({ url: `${MY_URL}/accept`, payload: { token } })],
    ['POST /my/collaborations/decline', ({ token }) => ({ url: `${MY_URL}/decline`, payload: { token } })],
    ['POST /my/collaborations/:id/accept', ({ id }) => ({ url: `${MY_URL}/${id}/accept`, payload: {} })],
    ['POST /my/collaborations/:id/decline', ({ id }) => ({ url: `${MY_URL}/${id}/decline`, payload: {} })],
  ])('should answer %s with 410 collaborator.invite.expired', async (_name, requestOf) => {
    const invite = await seedStoredExpiredInvite();

    expectExpired(await app.inject({ method: 'POST', headers: collaboratorHeaders(), ...requestOf(invite) }));
  });
});
