import { Prisma } from '@prisma/client';
import { STUDENT_FEATURES_DEFAULTS, WeekStatus } from '../constants/consistency-ranking.js';
import { shouldUseJoker, studentWeeks } from '../helpers/consistency-streak.js';
import { historyOf } from './consistency-student-history-service.js';

const { Decimal } = Prisma;

const LOCK_KEY_PREFIX = 'consistency-joker';

// Whether a closing row may spend a joker: a valid week below the threshold
function isJokerCandidate(row, threshold) {
  return row.status === WeekStatus.VALID && new Decimal(row.score).lt(threshold);
}

// Takes the transaction-scoped advisory lock of each student, in student id order so two trainers never deadlock
async function lockStudents(tx, studentIds) {
  for (const studentId of [...studentIds].sort()) {
    const key = `${LOCK_KEY_PREFIX}:${studentId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
  }
}

// Calendar week of the closing row merged with the same week the student already closed with other trainers (GAM-03, GAM-04)
function mergedWeek(weeks, row) {
  const [closing] = studentWeeks([row]);
  const sameWeek = weeks.find((week) => week.weekStart === closing.weekStart);
  if (!sameWeek) return closing;
  const [merged] = studentWeeks([{ ...sameWeek, streakThreshold: sameWeek.threshold }, row]);
  return merged;
}

// Student ids whose closing row uses the held joker, read from the history with every trainer under the student lock
async function studentsUsingJoker(tx, candidates) {
  const studentIds = candidates.map((row) => row.studentId);
  await lockStudents(tx, studentIds);
  const history = await historyOf(tx, studentIds, { upTo: candidates[0].weekStart });
  const using = new Set();
  for (const row of candidates) {
    const weeks = history.get(row.studentId) ?? [];
    if (shouldUseJoker(weeks, mergedWeek(weeks, row), { jokerEnabled: true })) using.add(row.studentId);
  }
  return using;
}

/**
 * Decides the joker of each closing row and stores the trainer threshold on it, never touching the score (GAM-01, GAM-04 to GAM-06).
 *
 * @param {object} tx - Prisma transaction client
 * @param {object[]} rows - results of one closing week, built by the close
 * @param {{ streakThreshold?: number, jokerEnabled?: boolean }} config - trainer config
 * @returns {Promise<object[]>} the rows with streakThreshold and jokerUsed
 */
export async function decideJokers(tx, rows, config) {
  const threshold = config?.streakThreshold ?? STUDENT_FEATURES_DEFAULTS.streakThreshold;
  const jokerEnabled = config?.jokerEnabled ?? STUDENT_FEATURES_DEFAULTS.jokerEnabled;
  const stamped = rows.map((row) => ({ ...row, streakThreshold: threshold, jokerUsed: false }));
  const candidates = jokerEnabled ? stamped.filter((row) => isJokerCandidate(row, threshold)) : [];
  if (candidates.length === 0) return stamped;
  const using = await studentsUsingJoker(tx, candidates);
  return stamped.map((row) => (using.has(row.studentId) ? { ...row, jokerUsed: true } : row));
}
