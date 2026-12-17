import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { COLLABORATOR_CAP } from '../../src/constants/collaborator.js';
import { OWNER_USER_ID, OWNER_EMAIL, seedCollaboratorWorld } from '../helpers/collaborator-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;

describe('GET /me (user-route) platformPlan.limits.collaboratorCap', () => {
  let app;

  const getMe = () =>
    app.inject({
      method: 'GET',
      url: '/me',
      headers: { authorization: `Bearer ${app.jwt.sign({ sub: OWNER_USER_ID, email: OWNER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE })}` },
    });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([DIAMOND, BETA])('should answer collaboratorCap 5 to a %s trainer', async (tier) => {
    state.world = seedCollaboratorWorld({ ownerTier: tier });

    const res = await getMe();

    expect(res.statusCode).toBe(200);
    expect(res.json().platformPlan.limits.collaboratorCap).toBe(COLLABORATOR_CAP);
  });

  it.each([FREE, STARTER, PRO, PLATINUM])('should answer collaboratorCap 0 to a %s trainer', async (tier) => {
    state.world = seedCollaboratorWorld({ ownerTier: tier });

    const res = await getMe();

    expect(res.statusCode).toBe(200);
    expect(res.json().platformPlan.limits.collaboratorCap).toBe(0);
  });
});
