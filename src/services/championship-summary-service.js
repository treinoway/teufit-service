/**
 * Championship summary of the trainer (fim de campeonato do personal) and the Parabenizar push (GAM-28 to GAM-32, AD-022, AD-069, AD-070).
 */

import { Prisma } from '@prisma/client';
import { AppError } from '../errors/app-error.js';
import { ChallengeFormat } from '../constants/challenge.js';
import {
  BadgeType,
  ConsistencyErrorCode,
  ConsistencyMessageCode,
  NotificationKind,
  NotificationSkipReason,
  NotificationStatus,
} from '../constants/consistency-ranking.js';
import { congratulationsText } from '../helpers/consistency-messages.js';
import { shortNameOf } from '../helpers/consistency-names.js';
import { weekStartFor } from '../helpers/consistency-week.js';
import { formatDateOnly } from '../helpers/date-helpers.js';
import { runNonCritical } from '../helpers/non-critical.js';
import { beforeAverages } from './championship-badge-service.js';
import { ownedChallenge } from './challenge-consistency-service.js';
import { getConfig } from './consistency-config-service.js';
import { deleteInvalid, tokensFor } from './push-token-service.js';

const { Decimal } = Prisma;
const SCORE_DECIMAL_PLACES = 4;
const STUDENT_SELECT = { select: { firstName: true, lastName: true, username: true } };
const SEAL_ORDER = Object.freeze([
  BadgeType.CHAMPIONSHIP_100,
  BadgeType.PODIUM,
  BadgeType.BIGGEST_EVOLUTION,
  BadgeType.STREAK,
  BadgeType.MILESTONE,
]);
const STUDENT_SEAL_TYPES = Object.freeze([BadgeType.STREAK, BadgeType.MILESTONE]);

// 409 for a championship that is not a closed weekly one (running, scheduled, cancelled or in the dates format)
function notAvailable() {
  return new AppError({
    httpStatus: 409,
    error: ConsistencyErrorCode.SUMMARY_NOT_AVAILABLE,
    messageCode: ConsistencyMessageCode.SUMMARY_NOT_AVAILABLE,
    message: 'The summary only exists for a closed weekly championship',
  });
}

// 503 when the push client is not configured (ENABLE_PUSH off or no service account)
function pushUnavailable() {
  return new AppError({
    httpStatus: 503,
    error: ConsistencyErrorCode.PUSH_UNAVAILABLE,
    messageCode: ConsistencyMessageCode.PUSH_UNAVAILABLE,
    message: 'Push notifications are unavailable',
  });
}

// 400 for students or seal lines outside the summary of the championship, or a request naming nobody
function invalidCongratulation(details) {
  return new AppError({
    httpStatus: 400,
    error: ConsistencyErrorCode.CONGRATULATION_INVALID,
    messageCode: ConsistencyMessageCode.CONGRATULATION_INVALID,
    message: 'Only students with a seal in this championship can be congratulated',
    details,
  });
}

// Weekly championship of the trainer that closed without being cancelled (404/403 as F2.5, else 409)
async function closedWeeklyChallenge(prisma, trainerUserId, challengeId) {
  const challenge = await ownedChallenge(prisma, trainerUserId, challengeId);
  if (challenge.format !== ChallengeFormat.WEEKS || !challenge.closedAt || challenge.cancelledAt) throw notAvailable();
  return challenge;
}

// Value rounded to the 4 places of the averages, as a number
function rounded(value) {
  return new Decimal(value).toDecimalPlaces(SCORE_DECIMAL_PLACES, Decimal.ROUND_HALF_UP).toNumber();
}

// Mean of the non-null values, or null without any
function meanOf(values) {
  const present = values.filter((value) => value !== null && value !== undefined);
  if (present.length === 0) return null;
  return rounded(present.reduce((sum, value) => sum.plus(value), new Decimal(0)).dividedBy(present.length));
}

// Frozen standings of the championship with the student names
function frozenRowsOf(prisma, challengeId) {
  return prisma.challengeConsistencyStanding.findMany({ where: { challengeId }, include: { student: STUDENT_SELECT } });
}

// Seals of the summary: the championship's own and the Sequência and Marco its participants earned in its weeks (AD-070)
function summarySealsOf(prisma, challenge, studentIds) {
  return prisma.consistencyBadge.findMany({
    where: {
      OR: [
        { challengeId: challenge.id },
        {
          challengeId: null,
          studentId: { in: studentIds },
          type: { in: [...STUDENT_SEAL_TYPES] },
          weekStart: { gte: challenge.startDate, lte: challenge.endDate },
        },
      ],
    },
    include: { student: STUDENT_SELECT },
  });
}

// Positions held by more than one ranked student
function tiedPositions(rows) {
  const counts = new Map();
  for (const row of rows) if (row.eligible && row.position !== null) counts.set(row.position, (counts.get(row.position) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([position]) => position));
}

// Seal line of the summary, with the student's final position and streak
function sealEntry(badge, standing, tied) {
  const position = standing?.eligible ? standing.position : null;
  return {
    badgeId: badge.id,
    studentId: badge.studentId,
    ...shortNameOf(badge.student),
    type: badge.type,
    level: badge.level,
    detail: badge.detail ?? null,
    position,
    tied: position !== null && tied.has(position),
    streak: standing?.streak ?? null,
    congratulatedAt: badge.congratulatedAt,
  };
}

// Summary order: seal type, then final position, then name
function bySealOrder(a, b) {
  const type = SEAL_ORDER.indexOf(a.type) - SEAL_ORDER.indexOf(b.type);
  if (type !== 0) return type;
  const position = (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER);
  if (position !== 0) return position;
  return a.displayName.localeCompare(b.displayName, 'pt-BR', { sensitivity: 'base' });
}

// Biggest evolution card from the stored seals: the rise and every tied student with before and after, or null
function biggestEvolutionOf(entries) {
  const holders = entries.filter((entry) => entry.type === BadgeType.BIGGEST_EVOLUTION && entry.detail);
  if (holders.length === 0) return null;
  return {
    rise: holders[0].detail.rise,
    students: holders.map((entry) => ({
      studentId: entry.studentId,
      displayName: entry.displayName,
      initials: entry.initials,
      before: entry.detail.before,
      after: entry.detail.after,
    })),
  };
}

// Students with at least one seal of the summary not yet congratulated
function pendingStudents(entries) {
  return new Set(entries.filter((entry) => entry.congratulatedAt === null).map((entry) => entry.studentId));
}

// Frozen rows and sorted seal lines of a closed championship
async function sealLinesOf(prisma, challenge) {
  const rows = await frozenRowsOf(prisma, challenge.id);
  const seals = await summarySealsOf(prisma, challenge, rows.map((row) => row.studentId));
  const byStudent = new Map(rows.map((row) => [row.studentId, row]));
  const tied = tiedPositions(rows);
  return { rows, entries: seals.map((badge) => sealEntry(badge, byStudent.get(badge.studentId), tied)).sort(bySealOrder) };
}

/**
 * Summary of a closed weekly championship for its trainer: averages (now and in the N weeks before, with the championship weights), the 100% students and the other seals (GAM-29, GAM-30).
 *
 * @param {object} prisma
 * @param {string} trainerUserId - authenticated trainer's user id
 * @param {string} challengeId
 * @returns {Promise<object>} summary of the championship
 */
export async function getChampionshipSummary(prisma, trainerUserId, challengeId) {
  const challenge = await closedWeeklyChallenge(prisma, trainerUserId, challengeId);
  const { rows, entries } = await sealLinesOf(prisma, challenge);
  const ranked = rows.filter((row) => row.eligible);
  const before = await beforeAverages(prisma, challenge, ranked.map((row) => row.studentId));
  const full = entries.filter((entry) => entry.type === BadgeType.CHAMPIONSHIP_100);
  return {
    challengeId: challenge.id,
    name: challenge.name,
    startDate: formatDateOnly(challenge.startDate),
    endDate: formatDateOnly(challenge.endDate),
    weeks: challenge.weeks,
    closedAt: challenge.closedAt,
    seenAt: challenge.summarySeenAt ?? null,
    rankedCount: ranked.length,
    average: meanOf(ranked.map((row) => row.average)),
    beforeAverage: meanOf([...before.values()]),
    fullCount: full.length,
    biggestEvolution: biggestEvolutionOf(entries),
    full,
    others: entries.filter((entry) => entry.type !== BadgeType.CHAMPIONSHIP_100),
    pendingCount: pendingStudents(entries).size,
  };
}

/**
 * Stores the first time the trainer saw the summary of a closed weekly championship; later calls keep it (GAM-28).
 *
 * @param {object} prisma
 * @param {string} trainerUserId
 * @param {string} challengeId
 * @param {Date} [now]
 * @returns {Promise<{ seenAt: Date }>}
 */
export async function markSummarySeen(prisma, trainerUserId, challengeId, now = new Date()) {
  const challenge = await closedWeeklyChallenge(prisma, trainerUserId, challengeId);
  if (challenge.summarySeenAt) return { seenAt: challenge.summarySeenAt };
  await prisma.challenge.updateMany({ where: { id: challenge.id, summarySeenAt: null }, data: { summarySeenAt: now } });
  const stored = await prisma.challenge.findUnique({ where: { id: challenge.id }, select: { summarySeenAt: true } });
  return { seenAt: stored.summarySeenAt };
}

// Name of the trainer as the student knows it
async function trainerNameOf(prisma, trainerUserId) {
  const user = await prisma.user.findUnique({ where: { id: trainerUserId }, select: { firstName: true, lastName: true, username: true } });
  return [user?.firstName, user?.lastName].filter(Boolean).join(' ') || user?.username || '';
}

// Students to congratulate: every one with a pending seal, or the listed ones, each required to hold a seal of the summary
function targetsOf(entries, target) {
  if (target?.all === true) return [...pendingStudents(entries)];
  const studentIds = [...new Set(target?.studentIds ?? [])];
  const holders = new Set(entries.map((entry) => entry.studentId));
  const invalid = studentIds.filter((studentId) => !holders.has(studentId));
  if (studentIds.length === 0 || invalid.length > 0) throw invalidCongratulation({ studentIds: invalid });
  return studentIds;
}

// Given seal lines grouped by student in summary order, each required to be a line of the summary (GAM-31)
function givenLinesByStudent(entries, badgeIds) {
  const given = new Set(badgeIds);
  const known = new Set(entries.map((entry) => entry.badgeId));
  const invalid = [...given].filter((badgeId) => !known.has(badgeId));
  if (given.size === 0 || invalid.length > 0) throw invalidCongratulation({ badgeIds: invalid });
  const groups = new Map();
  for (const entry of entries.filter((line) => given.has(line.badgeId))) {
    groups.set(entry.studentId, [...(groups.get(entry.studentId) ?? []), entry]);
  }
  return groups;
}

// Seal lines to congratulate per student: the given lines, or every line of the targeted students
function linesByStudent(entries, target) {
  if (target?.badgeIds && target.all !== true) return givenLinesByStudent(entries, target.badgeIds);
  return new Map(targetsOf(entries, target).map((studentId) => [studentId, entries.filter((entry) => entry.studentId === studentId)]));
}

// Sends the message to every device: sent if one took it, failed on a transient error, else skipped (invalid tokens deleted, GAM-36)
async function sendToDevices(prisma, fcm, tokens, message, now) {
  if (tokens.length === 0) return { status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.NO_TOKEN };
  const outcomes = [];
  for (const token of tokens) {
    const outcome = await fcm.send(token, message);
    if (outcome.invalidToken) await deleteInvalid(prisma, token);
    outcomes.push(outcome);
  }
  if (outcomes.some((outcome) => outcome.ok)) return { status: NotificationStatus.SENT, sentAt: now };
  if (outcomes.some((outcome) => outcome.transient)) return { status: NotificationStatus.FAILED };
  return { status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.INVALID_TOKEN };
}

// Logs the congratulation push of the student, outside the weekly system limit (system false)
function logCongratulation(prisma, { userId, dedupKey, weekStartDate }, outcome) {
  const result = { status: outcome.status, reason: outcome.reason ?? null, sentAt: outcome.sentAt ?? null };
  return prisma.notificationLog.upsert({
    where: { userId_dedupKey: { userId, dedupKey } },
    create: { userId, kind: NotificationKind.CONGRATS, dedupKey, system: false, weekStart: weekStartDate, attempts: 1, ...result },
    update: { ...result, attempts: { increment: 1 } },
  });
}

// Pushes one student the congratulation naming the highest pending seal and marks those pending seals on success (GAM-31)
async function congratulateStudent(prisma, fcm, pending, context) {
  const [first] = pending;
  const message = congratulationsText(context.trainerName, first, { challengeId: context.challenge.id, name: context.challenge.name });
  const tokens = (await tokensFor(prisma, [first.studentId])).get(first.studentId) ?? [];
  const outcome = await sendToDevices(prisma, fcm, tokens, message, context.now);
  await logCongratulation(prisma, { userId: first.studentId, dedupKey: `${NotificationKind.CONGRATS}:${first.badgeId}`, weekStartDate: context.weekStartDate }, outcome);
  if (outcome.status !== NotificationStatus.SENT) return false;
  await prisma.consistencyBadge.updateMany({
    where: { id: { in: pending.map((entry) => entry.badgeId) }, congratulatedAt: null },
    data: { congratulatedAt: context.now },
  });
  return true;
}

// Midnight-UTC Date of the civil week of the instant in the trainer's time zone
async function weekStartDateOf(prisma, trainerId, now) {
  const { timeZone } = await getConfig(prisma, trainerId, now);
  const { year, month, day } = weekStartFor(now, timeZone);
  return new Date(Date.UTC(year, month - 1, day));
}

/**
 * Parabenizar: pushes "<Treinador> te parabenizou: <selo> no <campeonato>." to each listed student (or all) not yet congratulated, and marks their seals; with badgeIds, names the seal of the given line (the highest when a student has several) and marks only those lines; FCM down leaves them unmarked (GAM-31, GAM-32, AD-022).
 *
 * @param {object} prisma
 * @param {{ send: Function }|null} fcm - FCM client, null when push is off
 * @param {string} trainerUserId
 * @param {string} challengeId
 * @param {{ studentIds?: string[], badgeIds?: string[], all?: boolean }} target
 * @param {Date} [now]
 * @returns {Promise<{ congratulatedStudentIds: string[], failedStudentIds: string[] }>}
 */
export async function congratulate(prisma, fcm, trainerUserId, challengeId, target, now = new Date()) {
  const challenge = await closedWeeklyChallenge(prisma, trainerUserId, challengeId);
  if (!fcm) throw pushUnavailable();
  const { entries } = await sealLinesOf(prisma, challenge);
  const lines = linesByStudent(entries, target);
  const context = {
    challenge,
    now,
    trainerName: await trainerNameOf(prisma, trainerUserId),
    weekStartDate: await weekStartDateOf(prisma, challenge.trainerId, now),
  };
  const congratulatedStudentIds = [];
  const failedStudentIds = [];
  for (const [studentId, studentLines] of lines) {
    const pending = studentLines.filter((entry) => entry.congratulatedAt === null);
    if (pending.length === 0) continue;
    let sent = false;
    await runNonCritical(`[championship-summary] congratulate ${studentId}`, async () => {
      sent = await congratulateStudent(prisma, fcm, pending, context);
    });
    (sent ? congratulatedStudentIds : failedStudentIds).push(studentId);
  }
  return { congratulatedStudentIds, failedStudentIds };
}
