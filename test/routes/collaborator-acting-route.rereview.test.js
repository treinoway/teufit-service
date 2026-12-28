import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/services/trainer-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listStudents: vi.fn(),
}));
vi.mock('../../src/services/exercise-template-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createExerciseTemplate: vi.fn(),
}));

import config from '../../config/index.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { listStudents } from '../../src/services/trainer-service.js';
import { createExerciseTemplate } from '../../src/services/exercise-template-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  STRANGER_EMAIL,
  allEditPermissions,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { FREE, DIAMOND } = PLATFORM_PLAN_TIERS;
const { ACTIVE, REMOVED } = CollaborationStatus;
const { STUDENTS, LIBRARY } = CollaboratorArea;
const { VIEW } = CollaboratorLevel;
const RATE_LIMIT_MAX = 3;
const RATE_LIMIT_WINDOW_GAP_MS = 2 * MINUTE_MS;
const FORBIDDEN = 403;
const TOO_MANY_REQUESTS = 429;
const STUDENTS_URL = '/trainer/students';
const EXERCISE_TEMPLATES_URL = '/trainer/exercise-templates';
const NEW_TEMPLATE = Object.freeze({ name: 'Supino', type: 'strength' });
const EMPTY_PAGE = { data: [], total: 0, page: 1, limit: 20 };

describe('collaborator-acting-hook re-review: refused acting requests still go through the global rate limiter (keyed by the actor)', () => {
  let app;
  let windowIndex = 0;
  const originalMax = { global: config.rateLimit.global.max, globalPerUser: config.rateLimit.globalPerUser.max };

  const tokenFor = (userId, email, roles) => app.jwt.sign({ sub: userId, email, roles, status: UserStatus.ACTIVE });
  const collaboratorAuth = () => ({ authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL, [])}` });
  const ownerAuth = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL, [Roles.TRAINER])}` });
  const collaborationId = () => state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
  const seed = (options) => {
    state.world = seedCollaboratorWorld({ collaboratorIsTrainer: true, ...options });
  };
  const acting = async (method, url, payload) => {
    const res = await app.inject({ method, url, payload, headers: { ...collaboratorAuth(), [COLLABORATION_HEADER]: collaborationId() } });
    await settle();
    return res;
  };
  const actingTimes = async (count, method, url, payload) => {
    const responses = [];
    for (let attempt = 0; attempt < count; attempt += 1) responses.push(await acting(method, url, payload));
    return responses;
  };
  const statusesOf = (responses) => responses.map((res) => res.statusCode);

  beforeAll(async () => {
    config.rateLimit.global.max = RATE_LIMIT_MAX;
    config.rateLimit.globalPerUser.max = RATE_LIMIT_MAX;
    vi.stubEnv('NODE_ENV', 'development');
    try {
      app = await setupApp();
      await app.ready();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  afterAll(async () => {
    if (app) await app.close();
    config.rateLimit.global.max = originalMax.global;
    config.rateLimit.globalPerUser.max = originalMax.globalPerUser;
  });

  beforeEach(() => {
    windowIndex += 1;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(NOW.getTime() + windowIndex * RATE_LIMIT_WINDOW_GAP_MS));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    listStudents.mockResolvedValue(EMPTY_PAGE.data);
    createExerciseTemplate.mockResolvedValue({});
  });

  afterEach(async () => {
    await settle();
    state.world = null;
    vi.useRealTimers();
  });

  describe.each([
    [CollaboratorMessageCode.ACCESS_DENIED, { collaborations: [collaborationRow({ status: REMOVED })] }, 'GET', STUDENTS_URL],
    [CollaboratorMessageCode.OWNER_PLAN_INACTIVE, { ownerTier: FREE, collaborations: [collaborationRow()] }, 'GET', STUDENTS_URL],
    [CollaboratorMessageCode.ROUTE_NOT_ALLOWED, { collaborations: [collaborationRow({ permissions: allEditPermissions() })] }, 'GET', '/trainer/platform-plan'],
    [CollaboratorMessageCode.PERMISSION_DENIED, { collaborations: [collaborationRow({ permissions: permissionsWith({ [LIBRARY]: VIEW }) })] }, 'GET', STUDENTS_URL],
  ])('refused with %s', (messageCode, seedOptions, method, url) => {
    it(`should refuse the first ${RATE_LIMIT_MAX} requests with 403 ${messageCode}`, async () => {
      seed(seedOptions);

      const responses = await actingTimes(RATE_LIMIT_MAX, method, url);

      expect(statusesOf(responses)).toEqual(Array(RATE_LIMIT_MAX).fill(FORBIDDEN));
      expect(responses.map((res) => res.json().messageCode)).toEqual(Array(RATE_LIMIT_MAX).fill(messageCode));
    });

    it(`should answer 429 to the request past the limit (${RATE_LIMIT_MAX + 1}th), not 403`, async () => {
      seed(seedOptions);
      await actingTimes(RATE_LIMIT_MAX, method, url);

      const res = await acting(method, url);

      expect(res.statusCode).toBe(TOO_MANY_REQUESTS);
    });
  });

  it(`should have the global limiter on in this app (a plain ${RATE_LIMIT_MAX + 1}th request is 429)`, async () => {
    seed({ collaborations: [collaborationRow()] });
    for (let attempt = 0; attempt < RATE_LIMIT_MAX; attempt += 1) await app.inject({ method: 'GET', url: STUDENTS_URL, headers: ownerAuth() });

    const res = await app.inject({ method: 'GET', url: STUDENTS_URL, headers: ownerAuth() });

    expect(res.statusCode).toBe(TOO_MANY_REQUESTS);
  });

  describe('the key is the actor', () => {
    const LIBRARY_ONLY = permissionsWith({ [LIBRARY]: VIEW });
    const actingIn = async (collaboration, auth = collaboratorAuth()) => {
      const res = await app.inject({ method: 'GET', url: STUDENTS_URL, headers: { ...auth, [COLLABORATION_HEADER]: collaboration.id } });
      await settle();
      return res;
    };
    const actingInTimes = async (count, collaboration) => {
      for (let attempt = 0; attempt < count; attempt += 1) await actingIn(collaboration);
    };
    const collaborationOf = (ownerTrainerId, collaboratorUserId = COLLABORATOR_USER_ID) =>
      state.world.row('trainerCollaboration', { ownerTrainerId, collaboratorUserId });

    it.each([
      [CollaboratorMessageCode.PERMISSION_DENIED, ACTIVE, DIAMOND],
      [CollaboratorMessageCode.ACCESS_DENIED, REMOVED, DIAMOND],
      [CollaboratorMessageCode.OWNER_PLAN_INACTIVE, ACTIVE, FREE],
    ])(
      "should count refusals with %s in one owner's account against the collaborator acting for another owner (429 there)",
      async (_messageCode, firstStatus, ownerTier) => {
        seed({
          ownerTier,
          collaborations: [
            collaborationRow({ status: firstStatus, permissions: LIBRARY_ONLY }),
            collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID, permissions: LIBRARY_ONLY }),
          ],
        });
        await actingInTimes(RATE_LIMIT_MAX, collaborationOf(OWNER_TRAINER_ID));

        const res = await actingIn(collaborationOf(OTHER_OWNER_TRAINER_ID));

        expect(res.statusCode).toBe(TOO_MANY_REQUESTS);
      },
    );

    it('should not throttle another collaborator of the same owner', async () => {
      seed({
        collaborations: [
          collaborationRow({ permissions: LIBRARY_ONLY }),
          collaborationRow({ collaboratorUserId: STRANGER_USER_ID, email: STRANGER_EMAIL, permissions: LIBRARY_ONLY }),
        ],
      });
      await actingInTimes(RATE_LIMIT_MAX + 1, collaborationOf(OWNER_TRAINER_ID));

      const res = await actingIn(collaborationOf(OWNER_TRAINER_ID, STRANGER_USER_ID), {
        authorization: `Bearer ${tokenFor(STRANGER_USER_ID, STRANGER_EMAIL, [])}`,
      });

      expect(res.statusCode).toBe(FORBIDDEN);
    });
  });

  describe('activity log of refused writes', () => {
    const actionRows = () => state.world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.ACTION });

    beforeEach(() => seed({ collaborations: [collaborationRow({ permissions: permissionsWith({ [STUDENTS]: VIEW, [LIBRARY]: VIEW }) })] }));

    it('should answer 429 to the refused write past the limit', async () => {
      const responses = await actingTimes(RATE_LIMIT_MAX + 1, 'POST', EXERCISE_TEMPLATES_URL, NEW_TEMPLATE);

      expect(statusesOf(responses)).toEqual([...Array(RATE_LIMIT_MAX).fill(FORBIDDEN), TOO_MANY_REQUESTS]);
    });

    it('should store only the refused writes within the limit (each with 403), none for the throttled one', async () => {
      await actingTimes(RATE_LIMIT_MAX + 1, 'POST', EXERCISE_TEMPLATES_URL, NEW_TEMPLATE);

      expect(actionRows()).toHaveLength(RATE_LIMIT_MAX);
      expect(actionRows().map((row) => row.statusCode)).toEqual(Array(RATE_LIMIT_MAX).fill(FORBIDDEN));
      expect(createExerciseTemplate).not.toHaveBeenCalled();
    });
  });
});
