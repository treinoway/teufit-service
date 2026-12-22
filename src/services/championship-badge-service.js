import { Prisma } from '@prisma/client';
import {
  BIGGEST_EVOLUTION_MIN_RISE,
  BadgeType,
  DEFAULT_CONFIG,
  PODIUM_BADGE_MAX_POSITION,
  WeekStatus,
} from '../constants/consistency-ranking.js';
import { rescoreClosedWeek } from '../helpers/championship-score.js';
import { liveAverage } from '../helpers/consistency-math.js';
import { weekBounds } from '../helpers/consistency-week.js';
import { scoringOf } from './challenge-consistency-service.js';
import { badgeKey } from './consistency-badge-service.js';
import { ruleForWeek } from './consistency-config-service.js';

const { Decimal } = Prisma;
const MS_PER_WEEK = 7 * 86400000;
const SCORE_DECIMAL_PLACES = 4;

// Civil date of a @db.Date value
function civilOf(date) {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// Number of weeks of the championship (N), from its stored count or its dates
function weeksOf(challenge) {
  if (challenge.weeks) return challenge.weeks;
  return Math.floor((challenge.endDate.getTime() - challenge.startDate.getTime()) / MS_PER_WEEK) + 1;
}

// Status and score of a week before the championship with the championship rule (late entry decided by the link), or as stored without a rule
function scoredWithChampionship(row, scoring, entry) {
  if (!scoring) return { status: row.status, score: row.score };
  return rescoreClosedWeek(row, scoring, entry);
}

// When each student's link with the trainer began
async function linkedAtOf(tx, trainerId, studentIds) {
  const links = await tx.trainerStudent.findMany({
    where: { trainerId, studentId: { in: studentIds } },
    select: { studentId: true, createdAt: true },
  });
  return new Map(links.map((link) => [link.studentId, link.createdAt]));
}

/**
 * Average of each student's valid weeks with the championship trainer in the N weeks before the start, rescored with the championship weights (AD-037, AD-067).
 *
 * @param {object} tx - Prisma client or transaction
 * @param {object} challenge - weekly championship
 * @param {string[]} studentIds
 * @returns {Promise<Map<string, object|null>>} Decimal average, or null without a valid week before
 */
export async function beforeAverages(tx, challenge, studentIds) {
  const averages = new Map(studentIds.map((studentId) => [studentId, null]));
  if (studentIds.length === 0) return averages;
  const from = new Date(challenge.startDate.getTime() - weeksOf(challenge) * MS_PER_WEEK);
  const [rows, linkedAt, rule] = await Promise.all([
    tx.consistencyWeeklyResult.findMany({
      where: { trainerId: challenge.trainerId, studentId: { in: studentIds }, weekStart: { gte: from, lt: challenge.startDate } },
    }),
    linkedAtOf(tx, challenge.trainerId, studentIds),
    ruleForWeek(tx, challenge.trainerId, civilOf(challenge.startDate)),
  ]);
  const scoring = scoringOf(challenge);
  const scores = new Map(studentIds.map((studentId) => [studentId, []]));
  for (const row of rows) {
    const entry = { linkedAt: linkedAt.get(row.studentId), weekStartInstant: weekBounds(civilOf(row.weekStart), rule).startInstant };
    const week = scoredWithChampionship(row, scoring, entry);
    if (week.status === WeekStatus.VALID) scores.get(row.studentId)?.push(week.score);
  }
  for (const [studentId, list] of scores) averages.set(studentId, liveAverage(list, null));
  return averages;
}

// Value rounded to the 4 places of the averages, as a number
function rounded(value) {
  return new Decimal(value).toDecimalPlaces(SCORE_DECIMAL_PLACES, Decimal.ROUND_HALF_UP).toNumber();
}

// Championship seal row of one student
function sealRow(challengeId, studentId, type, detail, now) {
  return {
    studentId,
    challengeId,
    type,
    level: null,
    weekStart: null,
    detail,
    uniqueKey: badgeKey(type, null, challengeId),
    earnedAt: now,
  };
}

// Whether every valid week of the student in the championship was at 100, with at least the podium minimum of valid weeks (GAM-08)
function closedAllAt100(row, minPodiumWeeks) {
  return row.validWeeks > 0 && row.validWeeks >= minPodiumWeeks && row.weeksAt100 === row.validWeeks;
}

// Whether the student finished 1st, 2nd or 3rd, ties included (GAM-09)
function onPodium(row) {
  return row.eligible && row.position !== null && row.position <= PODIUM_BADGE_MAX_POSITION;
}

// Students with the biggest rise from the N weeks before, at least 10 points, every tie included (GAM-10)
async function biggestEvolution(tx, challenge, rows) {
  const withAverage = rows.filter((row) => row.average !== null);
  const before = await beforeAverages(tx, challenge, withAverage.map((row) => row.studentId));
  const rises = withAverage
    .filter((row) => before.get(row.studentId) !== null)
    .map((row) => ({ row, before: before.get(row.studentId), rise: rounded(new Decimal(row.average).minus(before.get(row.studentId))) }));
  if (rises.length === 0) return [];
  const best = Math.max(...rises.map((entry) => entry.rise));
  if (best < BIGGEST_EVOLUTION_MIN_RISE) return [];
  return rises.filter((entry) => entry.rise === best);
}

/**
 * Grants Campeonato 100%, Pódio and Maior evolução of a closing weekly championship from its frozen standings, stored on the championship (GAM-08 to GAM-10, GAM-13).
 *
 * @param {object} tx - Prisma transaction client of the championship close
 * @param {object} challenge - weekly championship being closed (never a cancelled one)
 * @param {object[]} frozenRows - ranked and entering rows of computeChallengeStandings
 * @param {Date} now
 * @returns {Promise<object[]>} the seal rows written (existing ones are skipped by the unique key)
 */
export async function awardChampionshipBadges(tx, challenge, frozenRows, now) {
  const minPodiumWeeks = challenge.minPodiumWeeks ?? DEFAULT_CONFIG.minPodiumWeeks;
  const seal = (studentId, type, detail) => sealRow(challenge.id, studentId, type, detail, now);
  const evolution = await biggestEvolution(tx, challenge, frozenRows);
  const rows = [
    ...frozenRows.filter((row) => closedAllAt100(row, minPodiumWeeks)).map((row) => seal(row.studentId, BadgeType.CHAMPIONSHIP_100, null)),
    ...frozenRows.filter(onPodium).map((row) => seal(row.studentId, BadgeType.PODIUM, { position: row.position })),
    ...evolution.map(({ row, before, rise }) =>
      seal(row.studentId, BadgeType.BIGGEST_EVOLUTION, { before: rounded(before), after: rounded(row.average), rise }),
    ),
  ];
  if (rows.length > 0) await tx.consistencyBadge.createMany({ data: rows, skipDuplicates: true });
  return rows;
}
