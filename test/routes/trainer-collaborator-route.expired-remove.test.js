import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  CollaborationStatus,
  CollaboratorActivityKind,
  CollaboratorActivityEvent,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  OWNER_USER_ID,
  OWNER_EMAIL,
  collaborationRow,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { EXPIRED, REVOKED } = CollaborationStatus;
const BASE_URL = '/trainer/collaborators';
const OK = 200;
const NO_CONTENT = 204;

describe('trainer-collaborator-route: DELETE /trainer/collaborators/:id on an expired invite', () => {
  let app;

  const ownerHeaders = () => ({
    authorization: `Bearer ${app.jwt.sign({ sub: OWNER_USER_ID, email: OWNER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE })}`,
  });
  const seedExpired = () => {
    state.world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: EXPIRED, collaboratorUserId: null, acceptedAt: null })] });
    return state.world.rows('trainerCollaboration')[0].id;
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
  });

  afterEach(async () => {
    await settle();
    state.world = null;
    vi.useRealTimers();
  });

  it('should answer 204 and store the invite as REVOKED with a "revoked" membership event', async () => {
    const id = seedExpired();

    const res = await app.inject({ method: 'DELETE', url: `${BASE_URL}/${id}`, headers: ownerHeaders() });

    expect(res.statusCode).toBe(NO_CONTENT);
    expect(state.world.row('trainerCollaboration', { id }).status).toBe(REVOKED);
    expect(state.world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.MEMBERSHIP, event: CollaboratorActivityEvent.REVOKED })).toHaveLength(1);
  });

  it('should drop the invite from GET /trainer/collaborators afterwards', async () => {
    const id = seedExpired();
    const before = await app.inject({ method: 'GET', url: BASE_URL, headers: ownerHeaders() });
    expect(before.json().items.map((item) => item.id)).toContain(id);

    await app.inject({ method: 'DELETE', url: `${BASE_URL}/${id}`, headers: ownerHeaders() });
    const after = await app.inject({ method: 'GET', url: BASE_URL, headers: ownerHeaders() });

    expect(after.statusCode).toBe(OK);
    expect(after.json().items.map((item) => item.id)).not.toContain(id);
  });
});
