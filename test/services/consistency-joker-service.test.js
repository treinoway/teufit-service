import { describe, it, expect, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { decideJokers } from '../../src/services/consistency-joker-service.js';
import { jokerState, studentWeeks } from '../../src/helpers/consistency-streak.js';
import { StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const TRAINER_ID = 'trainer-1';
const OTHER_TRAINER_ID = 'trainer-2';
const STUDENT_WITH_JOKER = 'b-student-with-joker';
const STUDENT_WITHOUT_JOKER = 'a-student-without-joker';
const CLOSING_WEEK = new Date('2026-11-09T00:00:00.000Z');
const PRIOR_WEEKS = ['2026-10-12', '2026-10-19', '2026-10-26', '2026-11-02'];

// Result row of the closing week as the close builds it, before the joker decision
function closingRow(studentId, status, score) {
  return {
    trainerId: TRAINER_ID,
    studentId,
    seasonId: null,
    weekStart: CLOSING_WEEK,
    pillars: {},
    weights: {},
    status,
    score: score === null ? null : new Decimal(score),
    closedAt: new Date('2026-11-15T21:00:00.000Z'),
  };
}

// Stored result of an earlier week, with any trainer
function storedRow(studentId, weekStart, score, trainerId = TRAINER_ID) {
  return {
    studentId,
    trainerId,
    weekStart: new Date(`${weekStart}T00:00:00.000Z`),
    status: WeekStatus.VALID,
    score: new Decimal(score),
    streakThreshold: StreakThreshold.FULL,
    jokerUsed: false,
  };
}

// Transaction double: the history query returns the stored rows of the requested students
function txWith(storedRows) {
  return {
    $executeRaw: vi.fn().mockResolvedValue(0),
    consistencyWeeklyResult: {
      findMany: vi.fn(async ({ where }) => storedRows.filter((row) => where.studentId.in.includes(row.studentId))),
    },
  };
}

// Four earlier weeks at 100 for the student with the joker (two with another trainer), one at 100 for the other
function historyWithOneJoker() {
  return [
    storedRow(STUDENT_WITH_JOKER, PRIOR_WEEKS[0], 100, OTHER_TRAINER_ID),
    storedRow(STUDENT_WITH_JOKER, PRIOR_WEEKS[1], 100, OTHER_TRAINER_ID),
    storedRow(STUDENT_WITH_JOKER, PRIOR_WEEKS[2], 100),
    storedRow(STUDENT_WITH_JOKER, PRIOR_WEEKS[3], 100),
    storedRow(STUDENT_WITHOUT_JOKER, PRIOR_WEEKS[3], 100),
  ];
}

// Joker flag and held jokers the student sees after the closing week, from every stored row
function shownAfterClose(storedRows) {
  const weeks = studentWeeks(storedRows.filter((row) => row.studentId === STUDENT_WITH_JOKER));
  const closing = weeks.find((week) => week.weekStart === '2026-11-09');
  return { jokerUsed: closing.jokerUsed, held: jokerState(weeks).held };
}

// Joker decision of each student, keyed by student id
function jokersOf(rows) {
  return Object.fromEntries(rows.map((row) => [row.studentId, row.jokerUsed]));
}

describe('decideJokers', () => {
  it('GAM-01 stores the trainer threshold on the closed week', async () => {
    const rows = [
      closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 86),
      closingRow(STUDENT_WITHOUT_JOKER, WeekStatus.NEUTRAL, null),
    ];

    const decided = await decideJokers(txWith(historyWithOneJoker()), rows, {
      streakThreshold: StreakThreshold.HIGH,
      jokerEnabled: true,
    });

    expect(decided.map((row) => row.streakThreshold)).toEqual([StreakThreshold.HIGH, StreakThreshold.HIGH]);
    expect(jokersOf(decided)).toEqual({ [STUDENT_WITH_JOKER]: false, [STUDENT_WITHOUT_JOKER]: false });

    const atFull = await decideJokers(txWith(historyWithOneJoker()), [closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 86)], {
      streakThreshold: StreakThreshold.FULL,
      jokerEnabled: true,
    });
    expect(atFull[0].streakThreshold).toBe(StreakThreshold.FULL);
    expect(atFull[0].jokerUsed).toBe(true);
  });

  it('GAM-04 uses the held joker on a valid week below the threshold', async () => {
    const tx = txWith(historyWithOneJoker());
    const rows = [
      closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 70),
      closingRow(STUDENT_WITHOUT_JOKER, WeekStatus.VALID, 70),
    ];

    const decided = await decideJokers(tx, rows, { streakThreshold: StreakThreshold.FULL, jokerEnabled: true });

    expect(jokersOf(decided)).toEqual({ [STUDENT_WITH_JOKER]: true, [STUDENT_WITHOUT_JOKER]: false });
    const lockedKeys = tx.$executeRaw.mock.calls.map((call) => call[1]);
    expect(lockedKeys).toHaveLength(2);
    expect(lockedKeys[0]).toContain(STUDENT_WITHOUT_JOKER);
    expect(lockedKeys[1]).toContain(STUDENT_WITH_JOKER);
    expect(tx.consistencyWeeklyResult.findMany.mock.calls[0][0].where.weekStart).toEqual({ lte: CLOSING_WEEK });

    const spentAlready = txWith([
      ...historyWithOneJoker(),
      { ...storedRow(STUDENT_WITH_JOKER, '2026-11-09', 50, OTHER_TRAINER_ID), jokerUsed: true },
    ]);
    const second = await decideJokers(spentAlready, [closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 70)], {
      streakThreshold: StreakThreshold.FULL,
      jokerEnabled: true,
    });
    expect(second[0].jokerUsed).toBe(false);
  });

  it('GAM-04 spends no joker on a week another trainer already closed at the threshold', async () => {
    const otherTrainerAt100 = { ...storedRow(STUDENT_WITH_JOKER, '2026-11-09', 100, OTHER_TRAINER_ID) };
    const stored = [...historyWithOneJoker(), otherTrainerAt100];

    const [decided] = await decideJokers(txWith(stored), [closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 70)], {
      streakThreshold: StreakThreshold.FULL,
      jokerEnabled: true,
    });

    expect(decided.jokerUsed).toBe(false);
    expect(shownAfterClose([...stored, decided])).toEqual({ jokerUsed: false, held: 1 });
  });

  it('GAM-04 gives the joker back when another trainer closes the same week at the threshold later', async () => {
    const config = { streakThreshold: StreakThreshold.FULL, jokerEnabled: true };
    const [first] = await decideJokers(txWith(historyWithOneJoker()), [closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 70)], config);
    expect(first.jokerUsed).toBe(true);

    const stored = [...historyWithOneJoker(), first];
    const later = { ...closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 100), trainerId: OTHER_TRAINER_ID };
    const [second] = await decideJokers(txWith(stored), [later], config);

    expect(second.jokerUsed).toBe(false);
    expect(shownAfterClose([...stored, second])).toEqual({ jokerUsed: false, held: 1 });
  });

  it('GAM-05 leaves the score untouched', async () => {
    const rows = [
      closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, '70.1234'),
      closingRow(STUDENT_WITHOUT_JOKER, WeekStatus.PAUSED, null),
    ];

    const decided = await decideJokers(txWith(historyWithOneJoker()), rows, {
      streakThreshold: StreakThreshold.FULL,
      jokerEnabled: true,
    });

    expect(decided[0].jokerUsed).toBe(true);
    expect(decided[0].score.toString()).toBe('70.1234');
    expect(decided[0].status).toBe(WeekStatus.VALID);
    expect(decided[1].score).toBeNull();
    expect(decided[1].status).toBe(WeekStatus.PAUSED);
    const { streakThreshold, jokerUsed, ...rest } = decided[0];
    expect({ streakThreshold, jokerUsed }).toEqual({ streakThreshold: StreakThreshold.FULL, jokerUsed: true });
    expect(rest).toEqual(rows[0]);
  });

  it('GAM-06 does not use a joker when jokers are off', async () => {
    const tx = txWith(historyWithOneJoker());

    const decided = await decideJokers(tx, [closingRow(STUDENT_WITH_JOKER, WeekStatus.VALID, 70)], {
      streakThreshold: StreakThreshold.FULL,
      jokerEnabled: false,
    });

    expect(decided[0].jokerUsed).toBe(false);
    expect(decided[0].streakThreshold).toBe(StreakThreshold.FULL);
  });
});
