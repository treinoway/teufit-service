import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { signupVerified } from '../helpers/signup-user.js';
import { ChallengeFormat, ChallengeMessageCode, ChallengeParticipantMode } from '../../src/constants/challenge.js';
import {
  BadgeType,
  ConsistencyMessageCode,
  NotificationKind,
  NotificationRoute,
} from '../../src/constants/consistency-ranking.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const MS_PER_DAY = 86400000;
const START = new Date(Date.UTC(2030, 0, 7));
const END = new Date(Date.UTC(2030, 0, 20));
const CLOSED_AT = new Date('2030-01-21T03:00:00.000Z');

let counter = 0;

// FCM double accepting every device token; it never calls the real FCM
const fcm = { send: vi.fn(async () => ({ ok: true })) };

e2eDescribe('championship summary', () => {
  let app;

  beforeAll(async () => {
    app = await setupApp({ logger: false, fcm });
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    fcm.send.mockClear();
  });

  async function createTrainer(firstName) {
    counter += 1;
    const signup = await signupVerified(app, {
      method: 'POST',
      url: '/auth/signup',
      payload: { email: `trainer+summary+${Date.now()}-${counter}@example.com`, password: 'StrongPassw0rd!' },
    });
    expect(signup.statusCode).toBe(201);
    const { user: { id: userId }, token: { accessToken } } = signup.json();
    const become = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: { authorization: `Bearer ${accessToken}` } });
    expect(become.statusCode).toBe(200);
    await prisma.user.update({ where: { id: userId }, data: { firstName, lastName: 'Alves' } });
    const trainer = await prisma.trainer.findUnique({ where: { userId }, select: { id: true } });
    await provisionTrainerPlan(trainer.id);
    return { trainerId: trainer.id, headers: { authorization: `Bearer ${become.json().token.accessToken}` } };
  }

  async function createStudent(trainerId, firstName, lastName) {
    counter += 1;
    const user = await prisma.user.create({
      data: { email: `e2e+summary-${Date.now()}-${counter}@example.com`, roles: [], firstName, lastName },
    });
    await prisma.trainerStudent.create({ data: { trainerId, studentId: user.id, createdAt: new Date(START.getTime() - 60 * MS_PER_DAY) } });
    await prisma.pushToken.create({ data: { userId: user.id, token: `device-${user.id}`, platform: 'ios', lastSeenAt: CLOSED_AT } });
    return user;
  }

  async function seedClosedChampionship(trainerId, { closedAt = CLOSED_AT } = {}) {
    const ana = await createStudent(trainerId, 'Ana', 'Souza');
    const bia = await createStudent(trainerId, 'Bia', 'Lima');
    const challenge = await prisma.challenge.create({
      data: {
        trainerId,
        name: 'Verão 2030',
        format: ChallengeFormat.WEEKS,
        weeks: 2,
        minPodiumWeeks: 1,
        startDate: START,
        endDate: END,
        participantMode: ChallengeParticipantMode.EXPLICIT,
        closedAt,
        participants: { create: [ana.id, bia.id].map((studentId) => ({ studentId })) },
      },
    });
    if (!closedAt) return { ana, bia, challenge };
    await prisma.challengeConsistencyStanding.createMany({
      data: [
        { challengeId: challenge.id, studentId: ana.id, position: 1, eligible: true, average: 100, validWeeks: 2, weeks100: 2, streak: 7, frozenAt: closedAt },
        { challengeId: challenge.id, studentId: bia.id, position: 2, eligible: true, average: 88, validWeeks: 2, weeks100: 0, streak: 4, frozenAt: closedAt },
      ],
    });
    const seal = (studentId, type, extra = {}) => ({
      studentId,
      challengeId: challenge.id,
      type,
      uniqueKey: `${type}:${extra.level ?? '-'}:${extra.challengeId === null ? '-' : challenge.id}`,
      earnedAt: closedAt,
      ...extra,
    });
    await prisma.consistencyBadge.createMany({
      data: [
        seal(ana.id, BadgeType.CHAMPIONSHIP_100),
        seal(ana.id, BadgeType.PODIUM, { detail: { position: 1 } }),
        seal(bia.id, BadgeType.PODIUM, { detail: { position: 2 } }),
        seal(bia.id, BadgeType.BIGGEST_EVOLUTION, { detail: { before: 72, after: 88, rise: 16 } }),
        seal(bia.id, BadgeType.STREAK, { challengeId: null, level: 4, weekStart: new Date(Date.UTC(2030, 0, 14)) }),
      ],
    });
    return { ana, bia, challenge };
  }

  it('GAM-28 serves the summary of a closed weekly championship and marks it seen', async () => {
    const trainer = await createTrainer('Marta');
    const { ana, bia, challenge } = await seedClosedChampionship(trainer.trainerId);
    const url = `/trainer/challenges/${challenge.id}/summary`;

    expect((await app.inject({ method: 'GET', url })).statusCode).toBe(401);
    const first = await app.inject({ method: 'GET', url, headers: trainer.headers });

    expect(first.statusCode).toBe(200);
    const summary = first.json();
    expect(summary).toMatchObject({
      challengeId: challenge.id,
      name: 'Verão 2030',
      startDate: '2030-01-07',
      endDate: '2030-01-20',
      weeks: 2,
      seenAt: null,
      rankedCount: 2,
      average: 94,
      beforeAverage: null,
      fullCount: 1,
      biggestEvolution: { rise: 16, students: [{ studentId: bia.id, displayName: 'Bia L.', initials: 'BL', before: 72, after: 88 }] },
      pendingCount: 2,
    });
    expect(new Date(summary.closedAt).getTime()).toBe(CLOSED_AT.getTime());
    expect(summary.full).toEqual([
      expect.objectContaining({
        studentId: ana.id,
        displayName: 'Ana S.',
        initials: 'AS',
        type: BadgeType.CHAMPIONSHIP_100,
        position: 1,
        tied: false,
        streak: 7,
        congratulatedAt: null,
        badgeId: expect.any(String),
      }),
    ]);
    expect(summary.others.map((row) => [row.studentId, row.type, row.level])).toEqual([
      [ana.id, BadgeType.PODIUM, null],
      [bia.id, BadgeType.PODIUM, null],
      [bia.id, BadgeType.BIGGEST_EVOLUTION, null],
      [bia.id, BadgeType.STREAK, 4],
    ]);

    const seen = await app.inject({ method: 'POST', url: `${url}/seen`, headers: trainer.headers });
    expect(seen.statusCode).toBe(200);
    const { seenAt } = seen.json();
    expect(seenAt).toEqual(expect.any(String));
    const again = await app.inject({ method: 'GET', url, headers: trainer.headers });
    expect(again.json().seenAt).toBe(seenAt);
  });

  it('GAM-28 refuses a running championship and another trainer', async () => {
    const trainer = await createTrainer('Marta');
    const other = await createTrainer('Paula');
    const { challenge: running } = await seedClosedChampionship(trainer.trainerId, { closedAt: null });
    const { challenge: closed } = await seedClosedChampionship(trainer.trainerId);

    const notClosed = await app.inject({ method: 'GET', url: `/trainer/challenges/${running.id}/summary`, headers: trainer.headers });
    expect(notClosed.statusCode).toBe(409);
    expect(notClosed.json()).toMatchObject({ messageCode: ConsistencyMessageCode.SUMMARY_NOT_AVAILABLE, error: expect.any(String), message: expect.any(String) });
    const foreign = await app.inject({ method: 'GET', url: `/trainer/challenges/${closed.id}/summary`, headers: other.headers });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.json().messageCode).toBe(ChallengeMessageCode.CHALLENGE_FORBIDDEN_NOT_OWNER);
    const foreignSeen = await app.inject({ method: 'POST', url: `/trainer/challenges/${closed.id}/summary/seen`, headers: other.headers });
    expect(foreignSeen.statusCode).toBe(403);
  });

  it('GAM-31 congratulates one student', async () => {
    const trainer = await createTrainer('Marta');
    const { ana, bia, challenge } = await seedClosedChampionship(trainer.trainerId);
    const url = `/trainer/challenges/${challenge.id}/congratulations`;

    const response = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { studentIds: [ana.id] } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ congratulatedStudentIds: [ana.id], failedStudentIds: [] });
    expect(fcm.send).toHaveBeenCalledTimes(1);
    expect(fcm.send).toHaveBeenCalledWith(`device-${ana.id}`, {
      title: 'Parabéns!',
      body: 'Marta Alves te parabenizou: Campeonato 100% no Verão 2030.',
      data: { kind: NotificationKind.CONGRATS, route: `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${challenge.id}`, challengeId: challenge.id },
    });
    const anaSeals = await prisma.consistencyBadge.findMany({ where: { studentId: ana.id } });
    expect(anaSeals.every((row) => row.congratulatedAt !== null)).toBe(true);
    const biaSeals = await prisma.consistencyBadge.findMany({ where: { studentId: bia.id } });
    expect(biaSeals.every((row) => row.congratulatedAt === null)).toBe(true);
    const summary = (await app.inject({ method: 'GET', url: `/trainer/challenges/${challenge.id}/summary`, headers: trainer.headers })).json();
    expect(summary.full[0].congratulatedAt).toEqual(expect.any(String));
    expect(summary.pendingCount).toBe(1);

    const stranger = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { studentIds: ['8b0f2a52-1111-4c1d-9c1e-000000000000'] } });
    expect(stranger.statusCode).toBe(400);
    expect(stranger.json().messageCode).toBe(ConsistencyMessageCode.CONGRATULATION_INVALID);
    const empty = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: {} });
    expect(empty.statusCode).toBe(400);
  });

  it('GAM-31 congratulates the seal of one line', async () => {
    const trainer = await createTrainer('Marta');
    const { ana, challenge } = await seedClosedChampionship(trainer.trainerId);
    const url = `/trainer/challenges/${challenge.id}/congratulations`;
    const podium = await prisma.consistencyBadge.findFirst({ where: { studentId: ana.id, type: BadgeType.PODIUM } });

    const response = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { badgeIds: [podium.id] } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ congratulatedStudentIds: [ana.id], failedStudentIds: [] });
    expect(fcm.send.mock.calls.map(([token, message]) => [token, message.body])).toEqual([
      [`device-${ana.id}`, 'Marta Alves te parabenizou: Pódio no Verão 2030.'],
    ]);
    const anaSeals = await prisma.consistencyBadge.findMany({ where: { studentId: ana.id } });
    expect(Object.fromEntries(anaSeals.map((row) => [row.type, row.congratulatedAt !== null]))).toEqual({
      [BadgeType.CHAMPIONSHIP_100]: false,
      [BadgeType.PODIUM]: true,
    });

    const stranger = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { badgeIds: ['8b0f2a52-1111-4c1d-9c1e-000000000000'] } });
    expect(stranger.statusCode).toBe(400);
    expect(stranger.json().messageCode).toBe(ConsistencyMessageCode.CONGRATULATION_INVALID);
    const empty = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { badgeIds: [] } });
    expect(empty.statusCode).toBe(400);
  });

  it('GAM-32 congratulates all pending students', async () => {
    const trainer = await createTrainer('Marta');
    const { ana, bia, challenge } = await seedClosedChampionship(trainer.trainerId);
    const url = `/trainer/challenges/${challenge.id}/congratulations`;
    await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { studentIds: [ana.id] } });
    fcm.send.mockClear();

    const response = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { all: true } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ congratulatedStudentIds: [bia.id], failedStudentIds: [] });
    expect(fcm.send.mock.calls.map(([token, message]) => [token, message.body])).toEqual([
      [`device-${bia.id}`, 'Marta Alves te parabenizou: Pódio no Verão 2030.'],
    ]);
    expect(await prisma.consistencyBadge.count({ where: { congratulatedAt: null } })).toBe(0);
    const summary = (await app.inject({ method: 'GET', url: `/trainer/challenges/${challenge.id}/summary`, headers: trainer.headers })).json();
    expect(summary.pendingCount).toBe(0);

    const twice = await app.inject({ method: 'POST', url, headers: trainer.headers, payload: { all: true } });
    expect(twice.json()).toEqual({ congratulatedStudentIds: [], failedStudentIds: [] });
  });

  it('GAM-31 answers 503 when push is off', async () => {
    const offline = await setupApp();
    try {
      const trainer = await createTrainer('Marta');
      const { ana, challenge } = await seedClosedChampionship(trainer.trainerId);

      const response = await offline.inject({
        method: 'POST',
        url: `/trainer/challenges/${challenge.id}/congratulations`,
        headers: trainer.headers,
        payload: { studentIds: [ana.id] },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json().messageCode).toBe(ConsistencyMessageCode.PUSH_UNAVAILABLE);
    } finally {
      await offline.close();
    }
  });
});
