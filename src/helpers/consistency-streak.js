import { Prisma } from '@prisma/client';
import {
  BadgeType,
  JOKER_EVERY_WEEKS,
  MAX_JOKERS_HELD,
  MILESTONE_BADGE_LEVELS,
  STREAK_BADGE_LEVELS,
  StreakThreshold,
  WeekStatus,
} from '../constants/consistency-ranking.js';

const { Decimal } = Prisma;

const STATUS_PRIORITY = Object.freeze({ [WeekStatus.VALID]: 2, [WeekStatus.PAUSED]: 1, [WeekStatus.NEUTRAL]: 0 });

// Calendar week key (YYYY-MM-DD of the Monday) of a stored result; a row without a week is a week of its own
function weekKeyOf(row, index) {
  if (!row.weekStart) return `#${index}`;
  return row.weekStart instanceof Date ? row.weekStart.toISOString().slice(0, 10) : String(row.weekStart);
}

// Whether row a beats row b as the week of the student: valid over paused over neutral, then the higher score
function isBetterRow(a, b) {
  const byStatus = (STATUS_PRIORITY[a.status] ?? 0) - (STATUS_PRIORITY[b.status] ?? 0);
  if (byStatus !== 0) return byStatus > 0;
  if (a.status !== WeekStatus.VALID) return false;
  return new Decimal(a.score).gt(b.score);
}

// Week of the student built from the best row of one calendar week; a joker counts only while that week stays below its threshold
function toWeek(key, best, jokerUsed) {
  const score = best.status === WeekStatus.VALID ? new Decimal(best.score) : null;
  const threshold = best.streakThreshold ?? StreakThreshold.FULL;
  return {
    weekStart: key,
    status: best.status,
    score,
    threshold,
    jokerUsed: jokerUsed && score !== null && score.lt(threshold),
  };
}

// One week per calendar week, most recent first: the highest score wins and a joker used by any row counts unless the week reached its threshold (AD-074, GAM-04)
export function studentWeeks(results) {
  const groups = new Map();
  for (const [index, row] of results.entries()) {
    const key = weekKeyOf(row, index);
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { best: row, jokerUsed: Boolean(row.jokerUsed) });
      continue;
    }
    if (isBetterRow(row, group.best)) group.best = row;
    group.jokerUsed = group.jokerUsed || Boolean(row.jokerUsed);
  }
  const entries = [...groups.entries()];
  // why: rows without a week (F1 callers) already come most recent first and keep their order
  if (results.every((row) => row.weekStart)) entries.sort(([a], [b]) => b.localeCompare(a));
  return entries.map(([key, group]) => toWeek(key, group.best, group.jokerUsed));
}

// Whether a valid week reached the threshold stored on it
function reachesThreshold(week) {
  return week.score.gte(week.threshold);
}

// Whether a valid week below its threshold was saved by a joker
function savedByJoker(week) {
  return week.jokerUsed && !reachesThreshold(week);
}

// Streak of the student (weeks most recent first): skips neutral, paused and joker weeks, stops at a valid week below the threshold
export function streakOf(weeks) {
  let streak = 0;
  for (const week of weeks) {
    if (week.status !== WeekStatus.VALID || savedByJoker(week)) continue;
    if (!reachesThreshold(week)) break;
    streak += 1;
  }
  return streak;
}

// Jokers held and valid weeks counted since the last one was earned; a joker week spends before it counts (AD-036)
export function jokerState(weeks) {
  let held = 0;
  let validSinceEarned = 0;
  for (const week of [...weeks].reverse()) {
    if (week.status !== WeekStatus.VALID) continue;
    if (savedByJoker(week)) held = 0;
    validSinceEarned += 1;
    if (validSinceEarned >= JOKER_EVERY_WEEKS) {
      held = Math.min(held + 1, MAX_JOKERS_HELD);
      validSinceEarned = 0;
    }
  }
  return { held, validSinceEarned };
}

// Whether the closing week uses the held joker: valid, below its threshold, jokers on and one held from earlier weeks
export function shouldUseJoker(weeks, week, { jokerEnabled }) {
  if (!jokerEnabled || week.status !== WeekStatus.VALID || reachesThreshold(week)) return false;
  const earlier = weeks.filter((other) => other.weekStart < week.weekStart);
  const sameWeekUsed = weeks.some((other) => other.weekStart === week.weekStart && other.jokerUsed);
  return !sameWeekUsed && jokerState(earlier).held === MAX_JOKERS_HELD;
}

// Total valid weeks at 100 of the student, one per calendar week, never reset (GAM-12)
export function weeksAt100Total(weeks) {
  return weeks.filter((week) => week.status === WeekStatus.VALID && week.score.gte(StreakThreshold.FULL)).length;
}

// Next seal to reach: the next Sequência level, then the next Marco level, with the progress (GAM-24)
export function nextBadge(streak, total) {
  const streakLevel = STREAK_BADGE_LEVELS.find((level) => level > streak);
  if (streakLevel) return { type: BadgeType.STREAK, level: streakLevel, current: streak, target: streakLevel };
  const milestoneLevel = MILESTONE_BADGE_LEVELS.find((level) => level > total);
  if (milestoneLevel) return { type: BadgeType.MILESTONE, level: milestoneLevel, current: total, target: milestoneLevel };
  return null;
}
