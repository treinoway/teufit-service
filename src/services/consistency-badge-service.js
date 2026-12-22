import {
  BADGE_KEY_EMPTY,
  BadgeType,
  MILESTONE_BADGE_LEVELS,
  STREAK_BADGE_LEVELS,
} from '../constants/consistency-ranking.js';
import { streakOf, weeksAt100Total } from '../helpers/consistency-streak.js';
import { historyOf } from './consistency-student-history-service.js';

const CHAMPIONSHIP_BADGE_TYPES = Object.freeze([
  BadgeType.CHAMPIONSHIP_100,
  BadgeType.PODIUM,
  BadgeType.BIGGEST_EVOLUTION,
]);

/**
 * Unique key of a seal of one student: type:level:challengeId, "-" for the missing parts.
 *
 * @param {string} type
 * @param {number|null} level
 * @param {string|null} challengeId
 * @returns {string}
 */
export function badgeKey(type, level, challengeId) {
  return [type, level ?? BADGE_KEY_EMPTY, challengeId ?? BADGE_KEY_EMPTY].join(':');
}

// Student seal rows (Sequência and Marco) reached by a streak and a total of weeks at 100
function studentBadgeRows(studentId, { streak, total }, weekStart, now) {
  const reached = [
    ...STREAK_BADGE_LEVELS.filter((level) => streak >= level).map((level) => [BadgeType.STREAK, level]),
    ...MILESTONE_BADGE_LEVELS.filter((level) => total >= level).map((level) => [BadgeType.MILESTONE, level]),
  ];
  return reached.map(([type, level]) => ({
    studentId,
    challengeId: null,
    type,
    level,
    weekStart,
    uniqueKey: badgeKey(type, level, null),
    earnedAt: now,
  }));
}

/**
 * Grants the Sequência and Marco seals the students reached with the week just closed, once per level (GAM-11 to GAM-13).
 *
 * @param {object} tx - Prisma transaction client
 * @param {string[]} studentIds
 * @param {Date} weekStartDate - Monday of the closed week, stored on the seal
 * @param {Date} now
 * @returns {Promise<object[]>} the seal rows written (existing ones are skipped by the unique key)
 */
export async function awardStudentBadges(tx, studentIds, weekStartDate, now) {
  const history = await historyOf(tx, studentIds, { upTo: weekStartDate });
  const rows = studentIds.flatMap((studentId) => {
    const weeks = history.get(studentId) ?? [];
    return studentBadgeRows(studentId, { streak: streakOf(weeks), total: weeksAt100Total(weeks) }, weekStartDate, now);
  });
  if (rows.length > 0) await tx.consistencyBadge.createMany({ data: rows, skipDuplicates: true });
  return rows;
}

// Next level of a seal ladder with the progress, or null when every level is reached
function nextLevel(type, levels, current) {
  const level = levels.find((candidate) => candidate > current);
  return level ? { type, level, current, target: level } : null;
}

// Earned seal as "Meus selos" shows it
function earnedSeal(badge) {
  return {
    type: badge.type,
    level: badge.level,
    challengeId: badge.challengeId,
    challengeName: badge.challenge?.name ?? null,
    earnedAt: badge.earnedAt,
  };
}

/**
 * "Meus selos" of the student: every seal earned (championship seals with the championship name), the next Sequência and Marco levels, and the championship seals never earned (AD-071).
 *
 * @param {object} prisma
 * @param {string} studentId
 * @param {{ hiddenPodiumChallengeIds?: string[] }} options - championships whose Pódio seal stays out (visibility off, AD-068)
 * @returns {Promise<{ earned: object[], inProgress: object[], locked: object[] }>}
 */
export async function sealsOf(prisma, studentId, { hiddenPodiumChallengeIds = [] } = {}) {
  const [badges, history] = await Promise.all([
    prisma.consistencyBadge.findMany({
      where: { studentId },
      include: { challenge: { select: { name: true } } },
      orderBy: { earnedAt: 'desc' },
    }),
    historyOf(prisma, [studentId]),
  ]);
  const hidden = new Set(hiddenPodiumChallengeIds);
  const earned = badges.filter((badge) => !(badge.type === BadgeType.PODIUM && hidden.has(badge.challengeId)));
  const weeks = history.get(studentId) ?? [];
  const inProgress = [
    nextLevel(BadgeType.STREAK, STREAK_BADGE_LEVELS, streakOf(weeks)),
    nextLevel(BadgeType.MILESTONE, MILESTONE_BADGE_LEVELS, weeksAt100Total(weeks)),
  ].filter(Boolean);
  const earnedTypes = new Set(earned.map((badge) => badge.type));
  const locked = CHAMPIONSHIP_BADGE_TYPES.filter((type) => !earnedTypes.has(type)).map((type) => ({ type }));
  return { earned: earned.map(earnedSeal), inProgress, locked };
}
