import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { awardStudentBadges, sealsOf } from '../../src/services/consistency-badge-service.js';
import { BadgeType, StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const STUDENT_ID = 'student-1';
const OLD_TRAINER = 'trainer-old';
const NEW_TRAINER = 'trainer-new';
const CLOSING_WEEK = new Date('2027-06-28T00:00:00.000Z');
const NOW = new Date('2027-07-04T21:00:00.000Z');
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Stored weeks of the student: `count` consecutive weeks ending at the closing week, each with the given score
function storedWeeks(count, scoreOf, trainerOf = () => NEW_TRAINER) {
  const closing = CLOSING_WEEK.getTime();
  return Array.from({ length: count }, (_, index) => ({
    studentId: STUDENT_ID,
    trainerId: trainerOf(index),
    weekStart: new Date(closing - (count - 1 - index) * WEEK_MS),
    status: WeekStatus.VALID,
    score: new Decimal(scoreOf(index)),
    streakThreshold: StreakThreshold.FULL,
    jokerUsed: false,
  }));
}

// Transaction double with the stored weeks and the badge writes
function txWith(rows, badges = []) {
  return {
    consistencyWeeklyResult: { findMany: vi.fn().mockResolvedValue(rows) },
    consistencyBadge: {
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
      findMany: vi.fn().mockResolvedValue(badges),
    },
  };
}

// Type and level of each seal written by awardStudentBadges
function awarded(tx) {
  return tx.consistencyBadge.createMany.mock.calls.flatMap(([args]) => args.data.map((row) => `${row.type}:${row.level}`));
}

describe('awardStudentBadges', () => {
  it('GAM-11 grants Sequência 4, 12 and 24', async () => {
    const at4 = txWith(storedWeeks(4, () => 100));
    await awardStudentBadges(at4, [STUDENT_ID], CLOSING_WEEK, NOW);
    expect(awarded(at4).filter((key) => key.startsWith(BadgeType.STREAK))).toEqual([`${BadgeType.STREAK}:4`]);

    const at24 = txWith(storedWeeks(24, () => 100));
    await awardStudentBadges(at24, [STUDENT_ID], CLOSING_WEEK, NOW);
    expect(awarded(at24).filter((key) => key.startsWith(BadgeType.STREAK))).toEqual([
      `${BadgeType.STREAK}:4`,
      `${BadgeType.STREAK}:12`,
      `${BadgeType.STREAK}:24`,
    ]);

    const at3 = txWith(storedWeeks(3, () => 100));
    await awardStudentBadges(at3, [STUDENT_ID], CLOSING_WEEK, NOW);
    expect(awarded(at3)).toEqual([]);

    const [args] = at24.consistencyBadge.createMany.mock.calls[0];
    expect(args.skipDuplicates).toBe(true);
  });

  it('GAM-12 grants Marco 10, 25, 50 and 100 that never reset', async () => {
    const brokenEveryFifth = (index) => (index % 5 === 4 ? 50 : 100);
    const tx = txWith(storedWeeks(65, brokenEveryFifth));

    await awardStudentBadges(tx, [STUDENT_ID], CLOSING_WEEK, NOW);

    expect(awarded(tx).filter((key) => key.startsWith(BadgeType.MILESTONE))).toEqual([
      `${BadgeType.MILESTONE}:10`,
      `${BadgeType.MILESTONE}:25`,
      `${BadgeType.MILESTONE}:50`,
    ]);
    expect(awarded(tx).filter((key) => key.startsWith(BadgeType.STREAK))).toEqual([]);

    const hundred = txWith(storedWeeks(100, () => 100, (index) => (index < 50 ? OLD_TRAINER : NEW_TRAINER)));
    await awardStudentBadges(hundred, [STUDENT_ID], CLOSING_WEEK, NOW);
    expect(awarded(hundred)).toContain(`${BadgeType.MILESTONE}:100`);
  });

  it('GAM-13 stores streak and milestone seals on the student without championship', async () => {
    const tx = txWith(storedWeeks(10, () => 100));

    await awardStudentBadges(tx, [STUDENT_ID], CLOSING_WEEK, NOW);

    const [args] = tx.consistencyBadge.createMany.mock.calls[0];
    expect(args.data).toHaveLength(2);
    for (const row of args.data) {
      expect(row.studentId).toBe(STUDENT_ID);
      expect(row.challengeId).toBeNull();
      expect(row.weekStart).toEqual(CLOSING_WEEK);
      expect(row.earnedAt).toEqual(NOW);
    }
    expect(args.data.map((row) => row.uniqueKey)).toEqual([`${BadgeType.STREAK}:4:-`, `${BadgeType.MILESTONE}:10:-`]);
  });
});

describe('sealsOf', () => {
  it('GAM-25 lists every seal with the championship name', async () => {
    const badges = [
      { type: BadgeType.STREAK, level: 4, challengeId: null, challenge: null, earnedAt: new Date('2027-05-02T21:00:00Z') },
      {
        type: BadgeType.CHAMPIONSHIP_100,
        level: null,
        challengeId: 'verao',
        challenge: { name: 'Verão 2027' },
        earnedAt: new Date('2027-04-04T21:00:00Z'),
      },
      { type: BadgeType.PODIUM, level: null, challengeId: 'verao', challenge: { name: 'Verão 2027' }, earnedAt: new Date('2027-04-04T21:00:00Z') },
      { type: BadgeType.PODIUM, level: null, challengeId: 'hidden', challenge: { name: 'Escondido' }, earnedAt: new Date('2027-03-07T21:00:00Z') },
    ];
    const prisma = txWith(storedWeeks(8, () => 100), badges);

    const seals = await sealsOf(prisma, STUDENT_ID, { hiddenPodiumChallengeIds: ['hidden'] });

    expect(seals.earned).toEqual([
      { type: BadgeType.STREAK, level: 4, challengeId: null, challengeName: null, earnedAt: badges[0].earnedAt },
      { type: BadgeType.CHAMPIONSHIP_100, level: null, challengeId: 'verao', challengeName: 'Verão 2027', earnedAt: badges[1].earnedAt },
      { type: BadgeType.PODIUM, level: null, challengeId: 'verao', challengeName: 'Verão 2027', earnedAt: badges[2].earnedAt },
    ]);
    expect(seals.inProgress).toEqual([
      { type: BadgeType.STREAK, level: 12, current: 8, target: 12 },
      { type: BadgeType.MILESTONE, level: 10, current: 8, target: 10 },
    ]);
    expect(seals.locked).toEqual([{ type: BadgeType.BIGGEST_EVOLUTION }]);
    expect(prisma.consistencyBadge.findMany.mock.calls[0][0].where).toEqual({ studentId: STUDENT_ID });
  });
});
