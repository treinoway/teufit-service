import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { weekStartFor } from '../../src/helpers/consistency-week.js';
import { ChallengeFormat, ChallengeParticipantMode, ChallengeVisibility } from '../../src/constants/challenge.js';
import {
  ANONYMOUS_DISPLAY_NAME,
  BadgeType,
  ConsistencyMessageCode,
  DEFAULT_CONFIG,
  MomentKind,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const URL = '/my/consistency-ranking/moments';
const ACK_URL = '/my/consistency-ranking/moments/ack';
const MS_PER_DAY = 86400000;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const FORBIDDEN_KEYS = ['studentId', 'email', 'phone', 'userId', 'firstName', 'lastName', 'birthDate', 'trainerId'];
const WEEK_AT_100 = Object.freeze({ workouts: { expected: 2, done: 2 }, cardio: { expected: 1, done: 1 } });

let counter = 0;

// Midnight-UTC Date of the Monday `offset` weeks from the current one, in the default trainer time zone
function mondayAt(offset) {
  const { year, month, day } = weekStartFor(new Date(), DEFAULT_CONFIG.timeZone);
  return new Date(Date.UTC(year, month - 1, day) + offset * MS_PER_WEEK);
}

// Keys of every object nested in a value
function nestedKeys(value) {
  if (Array.isArray(value)) return value.flatMap(nestedKeys);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...nestedKeys(child)]);
}

e2eDescribe('my consistency moments', () => {
  let app;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  function createUser(prefix, data = {}) {
    counter += 1;
    return prisma.user.create({ data: { email: `e2e+${prefix}-${Date.now()}-${counter}@example.com`, roles: [], ...data } });
  }

  async function createTrainer() {
    const user = await createUser('moments-trainer', { firstName: 'Marta' });
    return prisma.trainer.create({ data: { userId: user.id } });
  }

  async function createStudent(trainerId, data) {
    const user = await createUser('moments-student', data);
    await prisma.trainerStudent.create({ data: { trainerId, studentId: user.id, createdAt: mondayAt(-30) } });
    const token = app.jwt.sign({ sub: user.id, email: user.email, roles: user.roles, status: user.status });
    return { ...user, headers: { authorization: `Bearer ${token}` } };
  }

  async function createClosedChampionship(trainerId, { name, visibility, standings, seals = [] }) {
    const closedAt = new Date(Date.now() - MS_PER_DAY);
    const challenge = await prisma.challenge.create({
      data: {
        trainerId,
        name,
        format: ChallengeFormat.WEEKS,
        weeks: 2,
        minPodiumWeeks: 1,
        startDate: mondayAt(-2),
        endDate: new Date(mondayAt(-1).getTime() + 6 * MS_PER_DAY),
        participantMode: ChallengeParticipantMode.EXPLICIT,
        visibility,
        closedAt,
        participants: { create: standings.map(({ studentId }) => ({ studentId, createdAt: mondayAt(-30) })) },
      },
    });
    await prisma.challengeConsistencyStanding.createMany({
      data: standings.map((row) => ({ challengeId: challenge.id, eligible: true, validWeeks: 2, streak: 2, frozenAt: closedAt, ...row })),
    });
    if (seals.length > 0) {
      await prisma.consistencyBadge.createMany({
        data: seals.map(({ studentId, type, detail = null }) => ({
          studentId,
          challengeId: challenge.id,
          type,
          detail,
          uniqueKey: `${type}:-:${challenge.id}`,
          earnedAt: closedAt,
        })),
      });
    }
    return challenge;
  }

  it('GAM-15 serves the pending moments and acknowledges one', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id, { firstName: 'Ana', lastName: 'Souza' });
    const lastMonday = mondayAt(-1);
    const closedAt = mondayAt(0);
    await prisma.consistencyWeeklyResult.create({
      data: {
        trainerId: trainer.id,
        studentId: ana.id,
        weekStart: lastMonday,
        status: WeekStatus.VALID,
        score: 100,
        pillars: WEEK_AT_100,
        weights: {},
        closedAt,
      },
    });
    await prisma.consistencyWeekClose.create({ data: { trainerId: trainer.id, weekStart: lastMonday, closedAt, studentsCount: 1 } });

    expect((await app.inject({ method: 'GET', url: URL })).statusCode).toBe(401);
    const first = await app.inject({ method: 'GET', url: URL, headers: ana.headers });

    expect(first.statusCode).toBe(200);
    const { moments } = first.json();
    expect(moments).toHaveLength(1);
    const key = `${MomentKind.WEEK_CLOSED}:${trainer.id}:${lastMonday.toISOString().slice(0, 10)}`;
    expect(moments[0]).toMatchObject({
      kind: MomentKind.WEEK_CLOSED,
      key,
      weekStart: lastMonday.toISOString().slice(0, 10),
      status: WeekStatus.VALID,
      score: 100,
      jokerUsed: false,
      streak: 1,
      highlight: null,
      shareEnabled: true,
    });
    expect(moments[0].statusLabel).toEqual(expect.any(String));
    expect(new Date(moments[0].closedAt).getTime()).toBe(closedAt.getTime());
    expect(moments[0].pillars.length).toBeGreaterThan(0);
    for (const pillar of moments[0].pillars) expect(pillar.pillarLabel).toEqual(expect.any(String));
    expect(nestedKeys(moments).filter((name) => FORBIDDEN_KEYS.includes(name))).toEqual([]);

    const ack = await app.inject({ method: 'POST', url: ACK_URL, headers: ana.headers, payload: { key } });
    expect(ack.statusCode).toBe(204);
    const again = await app.inject({ method: 'POST', url: ACK_URL, headers: ana.headers, payload: { key } });
    expect(again.statusCode).toBe(204);
    expect(await prisma.consistencyMomentAck.count({ where: { studentId: ana.id, momentKey: key } })).toBe(1);

    const after = await app.inject({ method: 'GET', url: URL, headers: ana.headers });
    expect(after.statusCode).toBe(200);
    expect(after.json()).toEqual({ moments: [] });
  });

  it('GAM-15 refuses an unknown moment key and a missing key', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id, { firstName: 'Ana', lastName: 'Souza' });

    const unknown = await app.inject({ method: 'POST', url: ACK_URL, headers: ana.headers, payload: { key: 'season_closed:x' } });
    expect(unknown.statusCode).toBe(400);
    expect(unknown.json()).toMatchObject({ messageCode: ConsistencyMessageCode.MOMENT_INVALID, error: expect.any(String), message: expect.any(String) });
    const missing = await app.inject({ method: 'POST', url: ACK_URL, headers: ana.headers, payload: {} });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().messageCode).toBe('validation.failed');
    expect((await app.inject({ method: 'POST', url: ACK_URL, payload: { key: 'week_closed:x' } })).statusCode).toBe(401);
  });

  it('GAM-52 applies the championship visibility to the closed championship', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id, { firstName: 'Ana', lastName: 'Souza', birthDate: new Date(Date.UTC(1990, 0, 1)) });
    const bia = await createStudent(trainer.id, { firstName: 'Bia', lastName: 'Lima', birthDate: new Date(Date.UTC(1991, 0, 1)) });
    const standings = [
      { studentId: ana.id, position: 1, average: 100, weeks100: 2 },
      { studentId: bia.id, position: 2, average: 88, weeks100: 0 },
    ];
    const seals = [
      { studentId: ana.id, type: BadgeType.PODIUM, detail: { position: 1 } },
      { studentId: bia.id, type: BadgeType.BIGGEST_EVOLUTION, detail: { before: 72, after: 88, rise: 16 } },
    ];
    const full = await createClosedChampionship(trainer.id, { name: 'Alfa', visibility: ChallengeVisibility.FULL, standings, seals });
    const off = await createClosedChampionship(trainer.id, { name: 'Beta', visibility: ChallengeVisibility.OFF, standings, seals });

    const response = await app.inject({ method: 'GET', url: URL, headers: ana.headers });

    expect(response.statusCode).toBe(200);
    const { moments } = response.json();
    expect(moments.map((moment) => [moment.kind, moment.challengeId])).toEqual([
      [MomentKind.CHAMPIONSHIP_CLOSED, full.id],
      [MomentKind.CHAMPIONSHIP_CLOSED, off.id],
    ]);
    const [shown, hidden] = moments;
    expect(shown).toMatchObject({
      key: `${MomentKind.CHAMPIONSHIP_CLOSED}:${full.id}`,
      name: 'Alfa',
      period: { startDate: mondayAt(-2).toISOString().slice(0, 10), endDate: expect.any(String) },
      visibility: ChallengeVisibility.FULL,
      position: 1,
      average: 100,
      weeks100: 2,
      weeksTotal: 2,
      newSeal: { type: BadgeType.PODIUM, level: null },
      podium: [
        { displayName: 'Ana S.', position: 1, average: 100, isMe: true },
        { displayName: ANONYMOUS_DISPLAY_NAME, position: 2, average: 88, isMe: false },
      ],
      club100: 1,
      biggestEvolution: { displayName: ANONYMOUS_DISPLAY_NAME, before: 72, after: 88 },
      shareEnabled: true,
    });
    expect(hidden).toMatchObject({
      key: `${MomentKind.CHAMPIONSHIP_CLOSED}:${off.id}`,
      name: 'Beta',
      visibility: ChallengeVisibility.OFF,
      position: null,
      faixa: null,
      average: null,
      weeks100: 2,
      newSeal: null,
      podium: null,
      club100: null,
      biggestEvolution: null,
      shareEnabled: false,
    });
    expect(nestedKeys(moments).filter((name) => FORBIDDEN_KEYS.includes(name))).toEqual([]);
  });

  it('GAM-52 hides the closed championship figures from a minor', async () => {
    const trainer = await createTrainer();
    const teen = await createStudent(trainer.id, { firstName: 'Teo', lastName: 'Dias', birthDate: new Date(Date.now() - 15 * 365 * MS_PER_DAY) });
    await createClosedChampionship(trainer.id, {
      name: 'Alfa',
      visibility: ChallengeVisibility.FULL,
      standings: [{ studentId: teen.id, position: 1, average: 100, weeks100: 2 }],
      seals: [{ studentId: teen.id, type: BadgeType.PODIUM, detail: { position: 1 } }],
    });

    const response = await app.inject({ method: 'GET', url: URL, headers: teen.headers });

    expect(response.statusCode).toBe(200);
    expect(response.json().moments[0]).toMatchObject({
      visibility: ChallengeVisibility.OFF,
      position: null,
      average: null,
      podium: null,
      newSeal: null,
      shareEnabled: false,
    });
  });
});
