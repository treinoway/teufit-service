import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  congratulate,
  getChampionshipSummary,
  markSummarySeen,
} from '../../src/services/championship-summary-service.js';
import {
  BadgeType,
  ConsistencyMessageCode,
  NotificationKind,
  NotificationRoute,
  NotificationStatus,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';
import { ChallengeFormat, ChallengeMessageCode } from '../../src/constants/challenge.js';

const { Decimal } = Prisma;

const TRAINER_USER_ID = 'trainer-user-1';
const TRAINER_ID = 'trainer-1';
const CHALLENGE_ID = 'champ-verao';
const NOW = new Date('2027-04-01T15:00:00.000Z');
const CLOSED_AT = new Date('2027-03-29T00:15:00.000Z');
const LINKED_AT = new Date('2026-06-01T12:00:00.000Z');
// Championship weights differ from the general ranking: workouts 60, cardio 40
const CHAMPIONSHIP_WEIGHTS = { workouts: 60, cardio: 40, diet: 0, feedback: 0, hydration: 0 };

// Date-only column value (midnight UTC), as Prisma returns @db.Date
const dateOnly = (iso) => new Date(`${iso}T00:00:00.000Z`);

// Closed weekly championship of 4 weeks from Monday 2027-03-01 with its own weights
function championship(overrides = {}) {
  return {
    id: CHALLENGE_ID,
    trainerId: TRAINER_ID,
    name: 'Verão 2027',
    format: ChallengeFormat.WEEKS,
    startDate: dateOnly('2027-03-01'),
    endDate: dateOnly('2027-03-28'),
    weeks: 4,
    minPodiumWeeks: 2,
    weights: CHAMPIONSHIP_WEIGHTS,
    activePillars: ['workouts', 'cardio'],
    cancelledAt: null,
    closedAt: CLOSED_AT,
    summarySeenAt: null,
    ...overrides,
  };
}

const STUDENTS = {
  ana: { firstName: 'Ana', lastName: 'Souza', username: null },
  bia: { firstName: 'Bia', lastName: 'Lima', username: null },
  caio: { firstName: 'Caio', lastName: 'Reis', username: null },
  carla: { firstName: 'Carla', lastName: 'Rocha', username: null },
  dani: { firstName: 'Dani', lastName: 'Melo', username: null },
};

// Frozen standing of a participant, as stored when the championship closed
function standing(studentId, { average, position, eligible = true, validWeeks = 4, weeks100 = 0, streak = 0 }) {
  return {
    challengeId: CHALLENGE_ID,
    studentId,
    position,
    eligible,
    average: average === null ? null : new Decimal(average),
    validWeeks,
    weeks100,
    streak,
    student: STUDENTS[studentId],
  };
}

// Stored seal row
function seal(id, studentId, type, { challengeId = CHALLENGE_ID, level = null, weekStart = null, detail = null, congratulatedAt = null } = {}) {
  return {
    id,
    studentId,
    challengeId,
    type,
    level,
    weekStart: weekStart ? dateOnly(weekStart) : null,
    detail,
    uniqueKey: `${type}:${level ?? '-'}:${challengeId ?? '-'}`,
    earnedAt: CLOSED_AT,
    congratulatedAt,
  };
}

// Stored result of a week before the championship: the stored score uses the general weights, the pillars give the championship score
function storedBefore(studentId, weekStart, { workouts, cardio }, storedScore = 95) {
  return {
    trainerId: TRAINER_ID,
    studentId,
    weekStart: dateOnly(weekStart),
    status: WeekStatus.VALID,
    score: new Decimal(storedScore),
    pillars: { workouts: { expected: 5, done: workouts }, cardio: { expected: 5, done: cardio } },
    weights: {},
  };
}

// Four weeks before the start Monday, with the same pillar counts
function fourWeeksBefore(studentId, counts) {
  return ['2027-02-01', '2027-02-08', '2027-02-15', '2027-02-22'].map((week) => storedBefore(studentId, week, counts));
}

// Whether a seal matches one branch of the summary query
function matchesBranch(row, where) {
  if ('challengeId' in where && row.challengeId !== where.challengeId) return false;
  if (where.studentId?.in && !where.studentId.in.includes(row.studentId)) return false;
  if (where.type?.in && !where.type.in.includes(row.type)) return false;
  if (where.weekStart) {
    if (!row.weekStart) return false;
    if (row.weekStart.getTime() < where.weekStart.gte.getTime() || row.weekStart.getTime() > where.weekStart.lte.getTime()) return false;
  }
  return true;
}

// Prisma double holding a championship, its frozen standings, seals, weeks before, device tokens and notification logs
function prismaWith({ challenge = championship(), standings = [], seals = [], weeks = [], tokens = {} } = {}) {
  const store = { challenge: { ...challenge }, seals: seals.map((row) => ({ ...row })), logs: [] };
  const prisma = {
    store,
    trainer: { findUnique: vi.fn().mockResolvedValue({ id: TRAINER_ID }) },
    user: { findUnique: vi.fn().mockResolvedValue({ firstName: 'Marta', lastName: 'Alves', username: null }) },
    challenge: {
      findUnique: vi.fn(async () => ({ ...store.challenge })),
      updateMany: vi.fn(async ({ where, data }) => {
        if (where.summarySeenAt === null && store.challenge.summarySeenAt !== null) return { count: 0 };
        Object.assign(store.challenge, data);
        return { count: 1 };
      }),
    },
    challengeConsistencyStanding: { findMany: vi.fn().mockResolvedValue(standings) },
    consistencyBadge: {
      findMany: vi.fn(async ({ where }) =>
        store.seals
          .filter((row) => where.OR.some((branch) => matchesBranch(row, branch)))
          .map((row) => ({ ...row, student: STUDENTS[row.studentId] })),
      ),
      updateMany: vi.fn(async ({ where, data }) => {
        const hit = store.seals.filter((row) => where.id.in.includes(row.id) && row.congratulatedAt === null);
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      }),
    },
    consistencyWeeklyResult: {
      findMany: vi.fn(async ({ where }) =>
        weeks.filter(
          (row) =>
            row.trainerId === where.trainerId &&
            where.studentId.in.includes(row.studentId) &&
            row.weekStart.getTime() >= where.weekStart.gte.getTime() &&
            row.weekStart.getTime() < where.weekStart.lt.getTime(),
        ),
      ),
    },
    trainerStudent: {
      findMany: vi.fn(async ({ where }) => where.studentId.in.map((studentId) => ({ studentId, createdAt: LINKED_AT }))),
    },
    consistencyScoringRule: { findFirst: vi.fn().mockResolvedValue(null) },
    consistencyRankingConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    pushToken: {
      findMany: vi.fn(async ({ where }) =>
        where.userId.in.flatMap((userId) => (tokens[userId] ?? []).map((token) => ({ userId, token }))),
      ),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    notificationLog: {
      upsert: vi.fn(async ({ create, update }) => {
        const existing = store.logs.find((row) => row.userId === create.userId && row.dedupKey === create.dedupKey);
        if (existing) Object.assign(existing, update);
        else store.logs.push({ ...create });
      }),
    },
  };
  return prisma;
}

// FCM double answering each device token with the given outcome (ok by default)
function createFcm(outcomes = {}) {
  return { send: vi.fn(async (token) => outcomes[token] ?? { ok: true }) };
}

// Seal ids marked as congratulated in the store
function congratulatedIds(prisma) {
  return prisma.store.seals.filter((row) => row.congratulatedAt !== null).map((row) => row.id).sort();
}

// Standings and seals of the Verão 2027 championship: Ana 100% at 1st, Bia 88 at 2nd with Maior evolução, Caio out of the ranking, Carla 5th
function verao() {
  return {
    standings: [
      standing('ana', { average: 100, position: 1, weeks100: 4, streak: 7 }),
      standing('bia', { average: 88, position: 2, streak: 3 }),
      standing('carla', { average: 76, position: 3, streak: 4 }),
      standing('caio', { average: 50, position: null, eligible: false, validWeeks: 1 }),
    ],
    seals: [
      seal('s-ana-100', 'ana', BadgeType.CHAMPIONSHIP_100),
      seal('s-ana-podium', 'ana', BadgeType.PODIUM, { detail: { position: 1 } }),
      seal('s-bia-podium', 'bia', BadgeType.PODIUM, { detail: { position: 2 } }),
      seal('s-bia-evolution', 'bia', BadgeType.BIGGEST_EVOLUTION, { detail: { before: 72, after: 88, rise: 16 } }),
      seal('s-carla-podium', 'carla', BadgeType.PODIUM, { detail: { position: 3 } }),
      seal('s-carla-streak', 'carla', BadgeType.STREAK, { challengeId: null, level: 4, weekStart: '2027-03-15' }),
      seal('s-carla-milestone', 'carla', BadgeType.MILESTONE, { challengeId: null, level: 10, weekStart: '2027-03-22' }),
      seal('s-carla-old-streak', 'carla', BadgeType.STREAK, { challengeId: null, level: 12, weekStart: '2027-02-22' }),
      seal('s-other-podium', 'zeca', BadgeType.PODIUM, { challengeId: 'other-champ', detail: { position: 1 } }),
      seal('s-zeca-streak', 'zeca', BadgeType.STREAK, { challengeId: null, level: 4, weekStart: '2027-03-15' }),
    ],
  };
}

describe('getChampionshipSummary', () => {
  it('GAM-29 returns the participants average and the N weeks before with the championship weights', async () => {
    const prisma = prismaWith({
      standings: [
        standing('ana', { average: 100, position: 1, weeks100: 4 }),
        standing('bia', { average: 88, position: 2 }),
        standing('caio', { average: 50, position: null, eligible: false, validWeeks: 1 }),
      ],
      seals: [
        seal('s-ana-100', 'ana', BadgeType.CHAMPIONSHIP_100),
        seal('s-bia-evolution', 'bia', BadgeType.BIGGEST_EVOLUTION, { detail: { before: 72, after: 88, rise: 16 } }),
      ],
      weeks: [
        ...fourWeeksBefore('bia', { workouts: 4, cardio: 3 }),
        ...fourWeeksBefore('caio', { workouts: 0, cardio: 0 }),
      ],
    });

    const summary = await getChampionshipSummary(prisma, TRAINER_USER_ID, CHALLENGE_ID);

    expect(summary).toMatchObject({
      challengeId: CHALLENGE_ID,
      name: 'Verão 2027',
      startDate: '2027-03-01',
      endDate: '2027-03-28',
      weeks: 4,
      closedAt: CLOSED_AT,
      seenAt: null,
      rankedCount: 2,
      average: 94,
      beforeAverage: 72,
      fullCount: 1,
      biggestEvolution: { rise: 16, students: [{ studentId: 'bia', displayName: 'Bia L.', initials: 'BL', before: 72, after: 88 }] },
    });
  });

  it('GAM-29 returns no average before when no ranked participant has a valid week before', async () => {
    const prisma = prismaWith({ standings: [standing('ana', { average: 100, position: 1, weeks100: 4 })] });

    const summary = await getChampionshipSummary(prisma, TRAINER_USER_ID, CHALLENGE_ID);

    expect(summary.average).toBe(100);
    expect(summary.beforeAverage).toBeNull();
    expect(summary.biggestEvolution).toBeNull();
    expect(summary.fullCount).toBe(0);
  });

  it('GAM-30 lists the 100% students and the other seals including streak and milestone of the championship weeks', async () => {
    const prisma = prismaWith(verao());

    const summary = await getChampionshipSummary(prisma, TRAINER_USER_ID, CHALLENGE_ID);

    expect(summary.full).toEqual([
      {
        badgeId: 's-ana-100',
        studentId: 'ana',
        displayName: 'Ana S.',
        initials: 'AS',
        type: BadgeType.CHAMPIONSHIP_100,
        level: null,
        detail: null,
        position: 1,
        tied: false,
        streak: 7,
        congratulatedAt: null,
      },
    ]);
    expect(summary.others.map((row) => [row.badgeId, row.type, row.level, row.position])).toEqual([
      ['s-ana-podium', BadgeType.PODIUM, null, 1],
      ['s-bia-podium', BadgeType.PODIUM, null, 2],
      ['s-carla-podium', BadgeType.PODIUM, null, 3],
      ['s-bia-evolution', BadgeType.BIGGEST_EVOLUTION, null, 2],
      ['s-carla-streak', BadgeType.STREAK, 4, 3],
      ['s-carla-milestone', BadgeType.MILESTONE, 10, 3],
    ]);
    expect(summary.others.find((row) => row.badgeId === 's-bia-evolution').detail).toEqual({ before: 72, after: 88, rise: 16 });
    expect(summary.pendingCount).toBe(3);
  });

  it('GAM-30 flags tied positions', async () => {
    const prisma = prismaWith({
      standings: [
        standing('ana', { average: 100, position: 1, weeks100: 4 }),
        standing('bia', { average: 95, position: 2 }),
        standing('carla', { average: 95, position: 2 }),
      ],
      seals: [
        seal('s-bia-podium', 'bia', BadgeType.PODIUM, { detail: { position: 2 } }),
        seal('s-ana-podium', 'ana', BadgeType.PODIUM, { detail: { position: 1 } }),
      ],
    });

    const summary = await getChampionshipSummary(prisma, TRAINER_USER_ID, CHALLENGE_ID);

    expect(summary.others.map((row) => [row.studentId, row.tied])).toEqual([
      ['ana', false],
      ['bia', true],
    ]);
  });

  it('refuses a running championship with 409 and another trainer with 403', async () => {
    const running = prismaWith({ challenge: championship({ closedAt: null }) });
    await expect(getChampionshipSummary(running, TRAINER_USER_ID, CHALLENGE_ID)).rejects.toMatchObject({
      httpStatus: 409,
      messageCode: ConsistencyMessageCode.SUMMARY_NOT_AVAILABLE,
    });
    const dates = prismaWith({ challenge: championship({ format: ChallengeFormat.DATES }) });
    await expect(getChampionshipSummary(dates, TRAINER_USER_ID, CHALLENGE_ID)).rejects.toMatchObject({ httpStatus: 409 });
    const cancelled = prismaWith({ challenge: championship({ cancelledAt: CLOSED_AT }) });
    await expect(getChampionshipSummary(cancelled, TRAINER_USER_ID, CHALLENGE_ID)).rejects.toMatchObject({ httpStatus: 409 });
    const foreign = prismaWith({ challenge: championship({ trainerId: 'other-trainer' }) });
    await expect(getChampionshipSummary(foreign, TRAINER_USER_ID, CHALLENGE_ID)).rejects.toMatchObject({
      httpStatus: 403,
      messageCode: ChallengeMessageCode.CHALLENGE_FORBIDDEN_NOT_OWNER,
    });
  });
});

describe('markSummarySeen', () => {
  it('GAM-28 stores the first time the trainer saw the summary', async () => {
    const prisma = prismaWith();

    const first = await markSummarySeen(prisma, TRAINER_USER_ID, CHALLENGE_ID, NOW);
    const again = await markSummarySeen(prisma, TRAINER_USER_ID, CHALLENGE_ID, new Date('2027-04-02T10:00:00.000Z'));

    expect(first).toEqual({ seenAt: NOW });
    expect(again).toEqual({ seenAt: NOW });
    expect(prisma.store.challenge.summarySeenAt).toEqual(NOW);
  });
});

describe('congratulate', () => {
  it('GAM-31 pushes one student and marks the seal', async () => {
    const prisma = prismaWith({ ...verao(), tokens: { ana: ['ana-phone'], bia: ['bia-phone'] } });
    const fcm = createFcm();

    const result = await congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { studentIds: ['ana'] }, NOW);

    expect(result).toEqual({ congratulatedStudentIds: ['ana'], failedStudentIds: [] });
    expect(fcm.send).toHaveBeenCalledTimes(1);
    expect(fcm.send).toHaveBeenCalledWith('ana-phone', {
      title: 'Parabéns!',
      body: 'Marta Alves te parabenizou: Campeonato 100% no Verão 2027.',
      data: { kind: NotificationKind.CONGRATS, route: `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${CHALLENGE_ID}`, challengeId: CHALLENGE_ID },
    });
    expect(congratulatedIds(prisma)).toEqual(['s-ana-100', 's-ana-podium']);
    expect(prisma.store.seals.find((row) => row.id === 's-ana-100').congratulatedAt).toEqual(NOW);
    expect(prisma.store.logs).toEqual([
      expect.objectContaining({
        userId: 'ana',
        kind: NotificationKind.CONGRATS,
        dedupKey: 'congrats:s-ana-100',
        system: false,
        status: NotificationStatus.SENT,
        sentAt: NOW,
      }),
    ]);
  });

  it('GAM-31 pushes the seal of the given line and marks only that line', async () => {
    const prisma = prismaWith({ ...verao(), tokens: { ana: ['ana-phone'], carla: ['carla-phone'] } });
    const fcm = createFcm();

    const result = await congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { badgeIds: ['s-ana-podium', 's-carla-streak', 's-carla-podium'] }, NOW);

    expect(result).toEqual({ congratulatedStudentIds: ['ana', 'carla'], failedStudentIds: [] });
    expect(fcm.send.mock.calls.map(([token, message]) => [token, message.body])).toEqual([
      ['ana-phone', 'Marta Alves te parabenizou: Pódio no Verão 2027.'],
      ['carla-phone', 'Marta Alves te parabenizou: Pódio no Verão 2027.'],
    ]);
    expect(congratulatedIds(prisma)).toEqual(['s-ana-podium', 's-carla-podium', 's-carla-streak']);
    expect(prisma.store.logs.map((log) => [log.userId, log.dedupKey])).toEqual([
      ['ana', 'congrats:s-ana-podium'],
      ['carla', 'congrats:s-carla-podium'],
    ]);

    const streakOnly = await congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { badgeIds: ['s-carla-milestone'] }, NOW);
    expect(streakOnly).toEqual({ congratulatedStudentIds: ['carla'], failedStudentIds: [] });
    expect(fcm.send.mock.calls.at(-1)[1].body).toBe('Marta Alves te parabenizou: Marco 10 no Verão 2027.');
    await expect(congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { badgeIds: ['s-carla-old-streak'] }, NOW)).rejects.toMatchObject({
      httpStatus: 400,
      messageCode: ConsistencyMessageCode.CONGRATULATION_INVALID,
    });
  });

  it('GAM-31 leaves the student unmarked when FCM fails and refuses a student without a seal', async () => {
    const prisma = prismaWith({ ...verao(), tokens: { ana: ['ana-phone'] } });
    const fcm = createFcm({ 'ana-phone': { transient: true } });

    const result = await congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { studentIds: ['ana'] }, NOW);

    expect(result).toEqual({ congratulatedStudentIds: [], failedStudentIds: ['ana'] });
    expect(congratulatedIds(prisma)).toEqual([]);
    expect(prisma.store.logs[0].status).toBe(NotificationStatus.FAILED);
    await expect(congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { studentIds: ['caio'] }, NOW)).rejects.toMatchObject({
      httpStatus: 400,
      messageCode: ConsistencyMessageCode.CONGRATULATION_INVALID,
    });
  });

  it('GAM-31 answers 503 without the push client', async () => {
    const prisma = prismaWith(verao());

    await expect(congratulate(prisma, null, TRAINER_USER_ID, CHALLENGE_ID, { studentIds: ['ana'] }, NOW)).rejects.toMatchObject({
      httpStatus: 503,
      messageCode: ConsistencyMessageCode.PUSH_UNAVAILABLE,
    });
  });

  it('GAM-32 pushes every listed student not yet congratulated', async () => {
    const { standings, seals } = verao();
    const marked = seals.map((row) => (row.studentId === 'ana' ? { ...row, congratulatedAt: CLOSED_AT } : row));
    const prisma = prismaWith({
      standings,
      seals: marked,
      tokens: { ana: ['ana-phone'], bia: ['bia-phone'], carla: ['carla-phone', 'carla-tablet'] },
    });
    const fcm = createFcm({ 'carla-phone': { invalidToken: true } });

    const result = await congratulate(prisma, fcm, TRAINER_USER_ID, CHALLENGE_ID, { all: true }, NOW);

    expect(result).toEqual({ congratulatedStudentIds: ['bia', 'carla'], failedStudentIds: [] });
    expect(fcm.send.mock.calls.map(([token, message]) => [token, message.body])).toEqual([
      ['bia-phone', 'Marta Alves te parabenizou: Pódio no Verão 2027.'],
      ['carla-phone', 'Marta Alves te parabenizou: Pódio no Verão 2027.'],
      ['carla-tablet', 'Marta Alves te parabenizou: Pódio no Verão 2027.'],
    ]);
    expect(prisma.pushToken.deleteMany).toHaveBeenCalledWith({ where: { token: 'carla-phone' } });
    expect(congratulatedIds(prisma)).toEqual([
      's-ana-100',
      's-ana-podium',
      's-bia-evolution',
      's-bia-podium',
      's-carla-milestone',
      's-carla-podium',
      's-carla-streak',
    ]);
    expect(prisma.store.seals.find((row) => row.id === 's-carla-old-streak').congratulatedAt).toBeNull();
  });

  it('GAM-32 leaves a student without a device unmarked', async () => {
    const prisma = prismaWith({ ...verao(), tokens: { ana: ['ana-phone'] } });

    const result = await congratulate(prisma, createFcm(), TRAINER_USER_ID, CHALLENGE_ID, { all: true }, NOW);

    expect(result).toEqual({ congratulatedStudentIds: ['ana'], failedStudentIds: ['bia', 'carla'] });
    expect(congratulatedIds(prisma)).toEqual(['s-ana-100', 's-ana-podium']);
    expect(prisma.store.logs.find((row) => row.userId === 'bia')).toMatchObject({ status: NotificationStatus.SKIPPED, reason: 'no_token' });
  });
});
