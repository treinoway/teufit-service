import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { historyOf } from '../../src/services/consistency-student-history-service.js';
import { StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const STUDENT_ANA = 'student-ana';
const STUDENT_BRUNO = 'student-bruno';
const OLD_TRAINER = 'trainer-old';
const NEW_TRAINER = 'trainer-new';

// Stored weekly result as Prisma returns it
function stored(studentId, trainerId, weekStart, score, extra = {}) {
  return {
    studentId,
    trainerId,
    weekStart: new Date(`${weekStart}T00:00:00.000Z`),
    status: WeekStatus.VALID,
    score: new Decimal(score),
    streakThreshold: StreakThreshold.FULL,
    jokerUsed: false,
    ...extra,
  };
}

// Prisma double whose weekly results query returns the given rows
function prismaWith(rows) {
  return { consistencyWeeklyResult: { findMany: vi.fn().mockResolvedValue(rows) } };
}

describe('historyOf', () => {
  it('GAM-48 reads the weeks of every trainer of the student', async () => {
    const prisma = prismaWith([
      stored(STUDENT_ANA, OLD_TRAINER, '2026-10-05', 100),
      stored(STUDENT_ANA, OLD_TRAINER, '2026-10-12', 100),
      stored(STUDENT_BRUNO, NEW_TRAINER, '2026-10-12', 70),
      stored(STUDENT_ANA, NEW_TRAINER, '2026-10-19', 60, { jokerUsed: true }),
      stored(STUDENT_ANA, NEW_TRAINER, '2026-10-26', 86, { streakThreshold: StreakThreshold.HIGH }),
    ]);
    const upTo = new Date('2026-10-26T00:00:00.000Z');

    const history = await historyOf(prisma, [STUDENT_ANA, STUDENT_BRUNO], { upTo });

    expect(prisma.consistencyWeeklyResult.findMany).toHaveBeenCalledTimes(1);
    const query = prisma.consistencyWeeklyResult.findMany.mock.calls[0][0];
    expect(query.where).toEqual({ studentId: { in: [STUDENT_ANA, STUDENT_BRUNO] }, weekStart: { lte: upTo } });
    expect(query.where.trainerId).toBeUndefined();

    const ana = history.get(STUDENT_ANA);
    expect(ana.map((week) => [week.weekStart, Number(week.score), week.threshold, week.jokerUsed])).toEqual([
      ['2026-10-26', 86, StreakThreshold.HIGH, false],
      ['2026-10-19', 60, StreakThreshold.FULL, true],
      ['2026-10-12', 100, StreakThreshold.FULL, false],
      ['2026-10-05', 100, StreakThreshold.FULL, false],
    ]);
    expect(history.get(STUDENT_BRUNO).map((week) => week.weekStart)).toEqual(['2026-10-12']);
  });

  it('returns an empty week list for a student without results and skips the query for no students', async () => {
    const prisma = prismaWith([]);

    const history = await historyOf(prisma, [STUDENT_ANA], {});
    expect(history.get(STUDENT_ANA)).toEqual([]);
    expect(prisma.consistencyWeeklyResult.findMany.mock.calls[0][0].where).toEqual({ studentId: { in: [STUDENT_ANA] } });

    const none = await historyOf(prisma, [], {});
    expect(none.size).toBe(0);
    expect(prisma.consistencyWeeklyResult.findMany).toHaveBeenCalledTimes(1);
  });
});
