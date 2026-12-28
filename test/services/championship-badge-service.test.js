import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { awardChampionshipBadges, beforeAverages } from '../../src/services/championship-badge-service.js';
import { BadgeType, WeekStatus } from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const TRAINER_ID = 'trainer-1';
const CHALLENGE_ID = 'champ-verao';
const NOW = new Date('2027-03-29T00:15:00.000Z');
const LINKED_AT = new Date('2026-06-01T12:00:00.000Z');
// Championship weights differ from the general ranking: workouts 60, cardio 40
const CHAMPIONSHIP_WEIGHTS = { workouts: 60, cardio: 40, diet: 0, feedback: 0, hydration: 0 };

// Date-only column value (midnight UTC), as Prisma returns @db.Date
const dateOnly = (iso) => new Date(`${iso}T00:00:00.000Z`);

// Weekly championship of 4 weeks from Monday 2027-03-01 with its own weights
function championship(overrides = {}) {
  return {
    id: CHALLENGE_ID,
    trainerId: TRAINER_ID,
    name: 'Verão 2027',
    format: 'weeks',
    startDate: dateOnly('2027-03-01'),
    endDate: dateOnly('2027-03-28'),
    weeks: 4,
    minPodiumWeeks: 2,
    weights: CHAMPIONSHIP_WEIGHTS,
    activePillars: ['workouts', 'cardio'],
    cancelledAt: null,
    closedAt: null,
    ...overrides,
  };
}

// Frozen standing row of a participant, as computeChallengeStandings returns it
function frozen(studentId, { average, position, eligible = true, validWeeks = 4, weeksAt100 = 0 }) {
  return {
    studentId,
    name: studentId,
    eligible,
    position,
    average: average === null ? null : new Decimal(average),
    validWeeks,
    weeksAt100,
    streak: 0,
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

// Transaction double: weekly results filtered by the query, links of every student, default rule, badge writes
function txWith(storedRows) {
  return {
    consistencyWeeklyResult: {
      findMany: vi.fn(async ({ where }) =>
        storedRows.filter(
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
    consistencyBadge: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
  };
}

// Students holding each seal type in the rows written
function holders(tx) {
  const rows = tx.consistencyBadge.createMany.mock.calls.flatMap(([args]) => args.data);
  const byType = {};
  for (const row of rows) byType[row.type] = [...(byType[row.type] ?? []), row.studentId].sort();
  return byType;
}

describe('beforeAverages', () => {
  it('averages the valid weeks of the N weeks before the start with the championship weights', async () => {
    const tx = txWith([
      ...fourWeeksBefore('bruno', { workouts: 4, cardio: 3 }),
      storedBefore('bruno', '2027-01-25', { workouts: 0, cardio: 0 }),
      storedBefore('bruno', '2027-03-01', { workouts: 0, cardio: 0 }),
      { ...storedBefore('bruno', '2027-02-08', { workouts: 0, cardio: 0 }), trainerId: 'other-trainer' },
    ]);

    const averages = await beforeAverages(tx, championship(), ['bruno', 'nobody']);

    expect(Number(averages.get('bruno'))).toBe(72);
    expect(averages.get('nobody')).toBeNull();
  });
});

describe('awardChampionshipBadges', () => {
  it('GAM-08 grants Campeonato 100% by the championship score with the podium minimum', async () => {
    const tx = txWith([]);
    const rows = [
      frozen('ana', { average: 100, position: 1, validWeeks: 4, weeksAt100: 4 }),
      frozen('bia', { average: 100, position: 1, validWeeks: 2, weeksAt100: 2 }),
      frozen('dani', { average: 100, position: null, eligible: false, validWeeks: 1, weeksAt100: 1 }),
      frozen('edu', { average: 97, position: 3, validWeeks: 4, weeksAt100: 3 }),
    ];

    await awardChampionshipBadges(tx, championship(), rows, NOW);

    expect(holders(tx)[BadgeType.CHAMPIONSHIP_100]).toEqual(['ana', 'bia']);
  });

  it('GAM-09 grants Pódio to 1st, 2nd and 3rd including ties', async () => {
    const tx = txWith([]);
    const rows = [
      frozen('ana', { average: 99, position: 1 }),
      frozen('bia', { average: 95, position: 2 }),
      frozen('caio', { average: 95, position: 2 }),
      frozen('duda', { average: 90, position: 3 }),
      frozen('enzo', { average: 90, position: 3 }),
      frozen('fabi', { average: 80, position: 6 }),
      frozen('gui', { average: 99, position: null, eligible: false, validWeeks: 1 }),
    ];

    await awardChampionshipBadges(tx, championship(), rows, NOW);

    const podium = tx.consistencyBadge.createMany.mock.calls[0][0].data.filter((row) => row.type === BadgeType.PODIUM);
    expect(podium.map((row) => [row.studentId, row.detail.position])).toEqual([
      ['ana', 1],
      ['bia', 2],
      ['caio', 2],
      ['duda', 3],
      ['enzo', 3],
    ]);
  });

  it('GAM-10 grants Maior evolução against the N weeks before with the championship weights', async () => {
    const tx = txWith([
      ...fourWeeksBefore('ana', { workouts: 5, cardio: 5 }),
      ...fourWeeksBefore('bruno', { workouts: 4, cardio: 3 }),
      ...fourWeeksBefore('carla', { workouts: 4, cardio: 3 }),
      ...fourWeeksBefore('davi', { workouts: 5, cardio: 2 }),
    ]);
    const rows = [
      frozen('ana', { average: 100, position: 1, weeksAt100: 4 }),
      frozen('bruno', { average: 88, position: 2 }),
      frozen('carla', { average: 88, position: 2 }),
      frozen('davi', { average: 80, position: 4 }),
      frozen('fred', { average: 95, position: 5 }),
    ];

    await awardChampionshipBadges(tx, championship(), rows, NOW);

    const evolution = tx.consistencyBadge.createMany.mock.calls[0][0].data.filter(
      (row) => row.type === BadgeType.BIGGEST_EVOLUTION,
    );
    expect(evolution.map((row) => [row.studentId, row.detail])).toEqual([
      ['bruno', { before: 72, after: 88, rise: 16 }],
      ['carla', { before: 72, after: 88, rise: 16 }],
    ]);

    const smallRise = txWith(fourWeeksBefore('bruno', { workouts: 5, cardio: 4 }));
    await awardChampionshipBadges(smallRise, championship(), [frozen('bruno', { average: 98, position: 1 })], NOW);
    expect(holders(smallRise)[BadgeType.BIGGEST_EVOLUTION]).toBeUndefined();
  });

  it('GAM-13 stores the championship seals on the championship', async () => {
    const tx = txWith(fourWeeksBefore('bruno', { workouts: 4, cardio: 3 }));
    const rows = [frozen('ana', { average: 100, position: 1, weeksAt100: 4 }), frozen('bruno', { average: 88, position: 2 })];

    await awardChampionshipBadges(tx, championship(), rows, NOW);

    const [args] = tx.consistencyBadge.createMany.mock.calls[0];
    expect(args.skipDuplicates).toBe(true);
    expect(args.data.map((row) => row.uniqueKey).sort()).toEqual([
      `${BadgeType.BIGGEST_EVOLUTION}:-:${CHALLENGE_ID}`,
      `${BadgeType.CHAMPIONSHIP_100}:-:${CHALLENGE_ID}`,
      `${BadgeType.PODIUM}:-:${CHALLENGE_ID}`,
      `${BadgeType.PODIUM}:-:${CHALLENGE_ID}`,
    ]);
    for (const row of args.data) {
      expect(row.challengeId).toBe(CHALLENGE_ID);
      expect(row.weekStart).toBeNull();
      expect(row.earnedAt).toEqual(NOW);
    }
  });
});
