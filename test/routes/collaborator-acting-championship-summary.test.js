import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));

import { setupApp } from '../helpers/setup-app.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ChallengeFormat } from '../../src/constants/challenge.js';
import { BadgeType } from '../../src/constants/consistency-ranking.js';
import {
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  OWNER_TRAINER_ID,
  OWNER_NAME,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STUDENT_ID,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { CHALLENGES } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const OK = 200;
const FORBIDDEN = 403;
const CHALLENGE_ID = '66666666-1111-4666-8666-666666666666';
const BADGE_ID = '66666666-2222-4666-8666-666666666666';
const PUSH_TOKEN = 'fcm-token-maria';
const SUMMARY_URL = `/trainer/challenges/${CHALLENGE_ID}/summary`;
const SEEN_URL = `/trainer/challenges/${CHALLENGE_ID}/summary/seen`;
const CONGRATULATIONS_URL = `/trainer/challenges/${CHALLENGE_ID}/congratulations`;
const CONGRATULATE_ALL = { all: true };

// Date-only column value (midnight UTC), as Prisma returns @db.Date.
const dateOnly = (iso) => new Date(`${iso}T00:00:00.000Z`);

// Closed weekly championship of the owner (4 weeks of November 2026), summary not seen yet.
function ownerChampionship() {
  return {
    id: CHALLENGE_ID,
    trainerId: OWNER_TRAINER_ID,
    name: 'Verão 2027',
    format: ChallengeFormat.WEEKS,
    startDate: dateOnly('2026-11-02'),
    endDate: dateOnly('2026-11-29'),
    weeks: 4,
    minPodiumWeeks: 2,
    cancelledAt: null,
    closedAt: new Date('2026-11-30T03:15:00.000Z'),
    summarySeenAt: null,
  };
}

// Championship 100% seal of the student, not congratulated; `student` is embedded because the world has no consistencyBadge relation.
function fullSeal() {
  return {
    id: BADGE_ID,
    studentId: STUDENT_ID,
    challengeId: CHALLENGE_ID,
    type: BadgeType.CHAMPIONSHIP_100,
    level: null,
    weekStart: null,
    detail: null,
    congratulatedAt: null,
    student: { firstName: 'Maria', lastName: 'Souza', username: null },
  };
}

// Builds an FCM client double whose sends all reach the device.
function createFcm() {
  return { send: vi.fn().mockResolvedValue({ ok: true }) };
}

describe("challenge-route: championship summary and Parabenizar while acting in the owner's account", () => {
  let app;
  const fcm = createFcm();

  const collaboratorToken = () => app.jwt.sign({ sub: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, roles: [], status: UserStatus.ACTIVE });
  const collaborationId = () => state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
  const acting = (method, url, payload) =>
    app.inject({ method, url, payload, headers: { authorization: `Bearer ${collaboratorToken()}`, [COLLABORATION_HEADER]: collaborationId() } });
  const seedWith = (level) => {
    state.world = seedCollaboratorWorld({
      collaborations: [collaborationRow({ permissions: permissionsWith({ [CHALLENGES]: level }) })],
      extra: {
        challenge: [ownerChampionship()],
        consistencyBadge: [fullSeal()],
        pushToken: [{ userId: STUDENT_ID, token: PUSH_TOKEN }],
      },
    });
  };
  const activityRows = () => state.world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.ACTION });
  const seal = () => state.world.row('consistencyBadge', { id: BADGE_ID });

  beforeAll(async () => {
    app = await setupApp({ logger: false, fcm });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fcm.send.mockReset();
    fcm.send.mockResolvedValue({ ok: true });
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
  });

  describe('challenges: view', () => {
    beforeEach(() => seedWith(VIEW));

    it("should answer GET /trainer/challenges/:id/summary with the owner's championship and its seals", async () => {
      const res = await acting('GET', SUMMARY_URL);

      expect(res.statusCode).toBe(OK);
      expect(res.json()).toMatchObject({
        challengeId: CHALLENGE_ID,
        seenAt: null,
        fullCount: 1,
        full: [expect.objectContaining({ badgeId: BADGE_ID, studentId: STUDENT_ID })],
        pendingCount: 1,
      });
    });

    it("should mark the owner's summary seen on POST /trainer/challenges/:id/summary/seen (a read sent as POST)", async () => {
      const res = await acting('POST', SEEN_URL);

      expect(res.statusCode).toBe(OK);
      expect(state.world.row('challenge', { id: CHALLENGE_ID }).summarySeenAt).toEqual(NOW);
    });

    it('should log nothing in the activity log for POST /trainer/challenges/:id/summary/seen', async () => {
      await acting('POST', SEEN_URL);
      await settle();

      expect(state.world.rows('collaboratorActivity')).toEqual([]);
    });

    it('should refuse POST /trainer/challenges/:id/congratulations with 403 collaborator.permissionDenied { area: challenges, required: edit }', async () => {
      const res = await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);

      expect(res.statusCode).toBe(FORBIDDEN);
      expect(res.json()).toMatchObject({
        error: expect.any(String),
        messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
        message: expect.any(String),
        details: { area: CHALLENGES, required: EDIT },
      });
    });

    it('should send no push and leave the seal unmarked when refusing the congratulations', async () => {
      await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);
      await settle();

      expect(fcm.send).not.toHaveBeenCalled();
      expect(seal().congratulatedAt).toBeNull();
      expect(state.world.rows('notificationLog')).toEqual([]);
    });

    it('should log the refused congratulations as a denied acting write with its 403 status', async () => {
      await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);
      await settle();

      expect(activityRows()).toEqual([
        expect.objectContaining({ area: CHALLENGES, verb: CollaboratorActivityVerb.CREATE, statusCode: FORBIDDEN, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });
  });

  describe('challenges: edit', () => {
    beforeEach(() => seedWith(EDIT));

    it("should congratulate the student of the owner's championship and mark the seal", async () => {
      const res = await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);

      expect(res.statusCode).toBe(OK);
      expect(res.json()).toEqual({ congratulatedStudentIds: [STUDENT_ID], failedStudentIds: [] });
      expect(seal().congratulatedAt).toEqual(NOW);
    });

    it('should push the congratulation in the name of the owner, not of the collaborator', async () => {
      await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);

      expect(fcm.send).toHaveBeenCalledTimes(1);
      expect(fcm.send).toHaveBeenCalledWith(PUSH_TOKEN, expect.objectContaining({ body: expect.stringContaining(`${OWNER_NAME} te parabenizou`) }));
    });

    it('should store the congratulations in the activity log as a create in the challenges area', async () => {
      await acting('POST', CONGRATULATIONS_URL, CONGRATULATE_ALL);
      await settle();

      expect(activityRows()).toEqual([
        expect.objectContaining({
          collaborationId: collaborationId(),
          ownerTrainerId: OWNER_TRAINER_ID,
          actorUserId: COLLABORATOR_USER_ID,
          area: CHALLENGES,
          verb: CollaboratorActivityVerb.CREATE,
          routePattern: '/trainer/challenges/:id/congratulations',
          params: { id: CHALLENGE_ID },
          statusCode: OK,
        }),
      ]);
    });

    it('should log nothing for POST /trainer/challenges/:id/summary/seen even with edit', async () => {
      await acting('POST', SEEN_URL);
      await settle();

      expect(state.world.rows('collaboratorActivity')).toEqual([]);
    });
  });
});
