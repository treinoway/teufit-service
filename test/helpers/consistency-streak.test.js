import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  studentWeeks,
  streakOf,
  jokerState,
  shouldUseJoker,
  weeksAt100Total,
  nextBadge,
} from '../../src/helpers/consistency-streak.js';
import { BadgeType, StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const TRAINER_A = 'trainer-a';
const TRAINER_B = 'trainer-b';

// Monday of the nth week of a fixed series (week 1 = 2026-09-07)
function monday(n) {
  return new Date(Date.UTC(2026, 8, 7 + (n - 1) * 7));
}

// Stored weekly result row as the close writes it
function row(n, score, { trainerId = TRAINER_A, threshold = StreakThreshold.FULL, jokerUsed = false } = {}) {
  return {
    trainerId,
    weekStart: monday(n),
    status: WeekStatus.VALID,
    score: new Decimal(score),
    streakThreshold: threshold,
    jokerUsed,
  };
}

// Stored row of a neutral or paused week
function emptyRow(n, status, trainerId = TRAINER_A) {
  return { trainerId, weekStart: monday(n), status, score: null, streakThreshold: StreakThreshold.FULL, jokerUsed: false };
}

// Weeks of the student from rows given in any order
function weeksOf(rows) {
  return studentWeeks(rows);
}

describe('studentWeeks', () => {
  it('keeps one week per calendar week, most recent first, with the highest score', () => {
    const weeks = weeksOf([row(1, 100), row(2, 70, { trainerId: TRAINER_A }), row(2, 90, { trainerId: TRAINER_B })]);
    expect(weeks.map((week) => [week.weekStart, Number(week.score)])).toEqual([
      ['2026-09-14', 90],
      ['2026-09-07', 100],
    ]);
  });
});

describe('streakOf', () => {
  it('GAM-01 counts a week at 85 when the week stored the 85 threshold', () => {
    const weeks = weeksOf([
      row(1, 100),
      row(2, 87, { threshold: StreakThreshold.HIGH }),
      row(3, 85, { threshold: StreakThreshold.HIGH }),
    ]);
    expect(streakOf(weeks)).toBe(3);

    const before85 = weeksOf([row(1, 100), row(2, 87), row(3, 100, { threshold: StreakThreshold.HIGH })]);
    expect(streakOf(before85)).toBe(1);

    const below85 = weeksOf([row(1, 100), row(2, '84.9999', { threshold: StreakThreshold.HIGH })]);
    expect(streakOf(below85)).toBe(0);
  });

  it('GAM-02 sums weeks across trainers and skips neutral and paused weeks', () => {
    const weeks = weeksOf([
      row(1, 100, { trainerId: TRAINER_A }),
      row(2, 100, { trainerId: TRAINER_A }),
      emptyRow(3, WeekStatus.NEUTRAL, TRAINER_B),
      row(4, 100, { trainerId: TRAINER_B }),
      emptyRow(5, WeekStatus.PAUSED, TRAINER_B),
      row(6, 100, { trainerId: TRAINER_B }),
    ]);
    expect(streakOf(weeks)).toBe(4);

    const brokenBefore = weeksOf([row(1, 100), row(2, 60), row(3, 100, { trainerId: TRAINER_B })]);
    expect(streakOf(brokenBefore)).toBe(1);

    const sameWeekTwoTrainers = weeksOf([
      row(1, 100, { trainerId: TRAINER_A }),
      row(2, 60, { trainerId: TRAINER_A }),
      row(2, 100, { trainerId: TRAINER_B }),
    ]);
    expect(streakOf(sameWeekTwoTrainers)).toBe(2);
    expect(streakOf([])).toBe(0);
  });

  it('GAM-04 keeps the streak over a joker week without adding it', () => {
    const weeks = weeksOf([
      row(1, 100),
      row(2, 100),
      row(3, 100),
      row(4, 100),
      row(5, 100),
      row(6, 70, { jokerUsed: true }),
      row(7, 100),
    ]);
    expect(streakOf(weeks)).toBe(6);

    const withoutJoker = weeksOf([row(1, 100), row(2, 100), row(3, 70), row(4, 100)]);
    expect(streakOf(withoutJoker)).toBe(1);
  });
});

describe('jokerState', () => {
  it('GAM-03 earns one joker every 4 valid weeks and holds at most 1', () => {
    expect(jokerState(weeksOf([row(1, 100), row(2, 60), row(3, 100)]))).toEqual({ held: 0, validSinceEarned: 3 });

    expect(jokerState(weeksOf([row(1, 100), row(2, 60), row(3, 100), row(4, 90)]))).toEqual({
      held: 1,
      validSinceEarned: 0,
    });

    const eightWeeks = weeksOf([1, 2, 3, 4, 5, 6, 7, 8].map((n) => row(n, 100)));
    expect(jokerState(eightWeeks).held).toBe(1);

    const neutralAndPaused = weeksOf([
      row(1, 100),
      emptyRow(2, WeekStatus.NEUTRAL),
      row(3, 100),
      emptyRow(4, WeekStatus.PAUSED),
      row(5, 100),
    ]);
    expect(jokerState(neutralAndPaused)).toEqual({ held: 0, validSinceEarned: 3 });

    const acrossTrainers = weeksOf([
      row(1, 100, { trainerId: TRAINER_A }),
      row(2, 100, { trainerId: TRAINER_A }),
      row(3, 100, { trainerId: TRAINER_B }),
      row(4, 100, { trainerId: TRAINER_B }),
    ]);
    expect(jokerState(acrossTrainers).held).toBe(1);

    const spent = weeksOf([row(1, 100), row(2, 100), row(3, 100), row(4, 100), row(5, 70, { jokerUsed: true })]);
    expect(jokerState(spent)).toEqual({ held: 0, validSinceEarned: 1 });
  });
});

describe('shouldUseJoker', () => {
  const fourAt100 = () => weeksOf([row(1, 100), row(2, 100), row(3, 100), row(4, 100)]);

  it('uses the held joker on a valid week below the threshold', () => {
    const [week] = weeksOf([row(5, 70)]);
    expect(shouldUseJoker(fourAt100(), week, { jokerEnabled: true })).toBe(true);

    const [atThreshold] = weeksOf([row(5, 100)]);
    expect(shouldUseJoker(fourAt100(), atThreshold, { jokerEnabled: true })).toBe(false);

    const [noJokerYet] = weeksOf([row(4, 70)]);
    expect(shouldUseJoker(weeksOf([row(1, 100), row(2, 100), row(3, 100)]), noJokerYet, { jokerEnabled: true })).toBe(
      false,
    );
  });

  it('GAM-06 never uses a joker when jokers are off', () => {
    const [week] = weeksOf([row(5, 70)]);
    expect(shouldUseJoker(fourAt100(), week, { jokerEnabled: false })).toBe(false);
    expect(shouldUseJoker(fourAt100(), week, { jokerEnabled: true })).toBe(true);

    const history = fourAt100();
    const brokenWeeks = [...weeksOf([row(5, 70)]), ...history];
    expect(streakOf(brokenWeeks)).toBe(0);
  });
});

describe('weeksAt100Total', () => {
  it('GAM-12 counts every week at 100 across trainers', () => {
    const weeks = weeksOf([
      row(1, 100, { trainerId: TRAINER_A }),
      row(2, 60, { trainerId: TRAINER_A }),
      row(3, 100, { trainerId: TRAINER_B }),
      row(3, 100, { trainerId: TRAINER_A }),
      emptyRow(4, WeekStatus.PAUSED, TRAINER_B),
      row(5, '99.9999', { trainerId: TRAINER_B }),
      row(6, 100, { trainerId: TRAINER_B }),
    ]);
    expect(weeksAt100Total(weeks)).toBe(3);
    expect(weeksAt100Total([])).toBe(0);
  });
});

describe('nextBadge', () => {
  it('GAM-24 returns the next streak or milestone level with the progress', () => {
    expect(nextBadge(5, 7)).toEqual({ type: BadgeType.STREAK, level: 12, current: 5, target: 12 });
    expect(nextBadge(0, 0)).toEqual({ type: BadgeType.STREAK, level: 4, current: 0, target: 4 });
    expect(nextBadge(4, 4)).toEqual({ type: BadgeType.STREAK, level: 12, current: 4, target: 12 });
    expect(nextBadge(24, 30)).toEqual({ type: BadgeType.MILESTONE, level: 50, current: 30, target: 50 });
    expect(nextBadge(30, 100)).toBeNull();
  });
});
