import { AppError } from '../errors/app-error.js';
import { ChallengeFormat, ChallengeVisibility } from '../constants/challenge.js';
import {
  BadgeType,
  ConsistencyErrorCode,
  ConsistencyMessageCode,
  MomentKind,
  momentKindValues,
  WeekStatus,
} from '../constants/consistency-ranking.js';
import { displayNameFor, effectiveVisibility, isMinor, podiumFrom, visibleFigures } from '../helpers/consistency-anonymize.js';
import { entryInstantOf, weekCountsFrom } from '../helpers/championship-entry.js';
import { rescoreClosedWeek } from '../helpers/championship-score.js';
import { liveAverage } from '../helpers/consistency-math.js';
import { shortNameOf } from '../helpers/consistency-names.js';
import { nextBadge, streakOf, weeksAt100Total } from '../helpers/consistency-streak.js';
import { weekBounds } from '../helpers/consistency-week.js';
import { civilDateInTimeZone, formatDateOnly } from '../helpers/date-helpers.js';
import { frozenStandings } from './challenge-consistency-service.js';
import { getConfig, ruleForWeek } from './consistency-config-service.js';
import { privacyByStudent } from './consistency-privacy-service.js';
import { historyOf } from './consistency-student-history-service.js';
import { activeLinksOf, championshipScoring, homeContextOf, weekBlockOf } from './consistency-student-overview-service.js';
import { materializeTargets } from './consistency-target-service.js';

const MS_PER_DAY = 86400000;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const DAYS_TO_SUNDAY = 6;
const FULL_SCORE = 100;
// why: a championship closed long ago (e.g. before the moments existed) must not pop up as new on the next app opening
const CHAMPIONSHIP_MOMENT_MAX_AGE_DAYS = 14;
const CHAMPIONSHIP_SEAL_ORDER = Object.freeze([BadgeType.CHAMPIONSHIP_100, BadgeType.PODIUM, BadgeType.BIGGEST_EVOLUTION]);
const USER_SELECT = Object.freeze({ id: true, firstName: true, lastName: true, username: true, birthDate: true });

// Civil date of a @db.Date value
function civilOf(date) {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// Number of a Decimal-like value, or null when absent
function numberOrNull(value) {
  return value === null || value === undefined ? null : Number(value);
}

// Monday of the last week of a championship (endDate is its Sunday)
function lastMondayOf(challenge) {
  return new Date(challenge.endDate.getTime() - DAYS_TO_SUNDAY * MS_PER_DAY);
}

// "YYYY-MM-DD" Mondays of a championship
function mondayKeysOf(challenge) {
  const keys = new Set();
  for (let time = challenge.startDate.getTime(); time <= lastMondayOf(challenge).getTime(); time += MS_PER_WEEK) {
    keys.add(formatDateOnly(new Date(time)));
  }
  return keys;
}

// Moment key of a trainer's closed week
function weekKeyOf(trainerId, weekStartDate) {
  return `${MomentKind.WEEK_CLOSED}:${trainerId}:${formatDateOnly(weekStartDate)}`;
}

// Moment key of a closed championship
function championshipKeyOf(challengeId) {
  return `${MomentKind.CHAMPIONSHIP_CLOSED}:${challengeId}`;
}

// Whether the student is under 18 today in the time zone
function isMinorOn(user, timeZone, now) {
  return isMinor(user?.birthDate ?? null, civilDateInTimeZone(now, timeZone));
}

// Recently closed weekly championships of the student, never the cancelled ones (GAM-50)
function closedChampionshipsOf(prisma, studentId, now) {
  return prisma.challenge.findMany({
    where: {
      format: ChallengeFormat.WEEKS,
      cancelledAt: null,
      closedAt: { gte: new Date(now.getTime() - CHAMPIONSHIP_MOMENT_MAX_AGE_DAYS * MS_PER_DAY) },
      participants: { some: { studentId } },
    },
  });
}

// Users with their privacy choice, keyed by id
async function peopleOf(prisma, studentIds) {
  if (studentIds.length === 0) return { users: new Map(), privacies: new Map() };
  const [users, privacies] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: studentIds } }, select: USER_SELECT }),
    privacyByStudent(prisma, studentIds),
  ]);
  return { users: new Map(users.map((user) => [user.id, user])), privacies };
}

// Function naming a peer as the student sees them: the own short name, or the F3 display name (GAM-55)
function peerNamer(studentId, { users, privacies }, { anonymousRanking, timeZone, now }) {
  return (peerId) => {
    const user = users.get(peerId);
    if (peerId === studentId) return shortNameOf(user).displayName;
    return displayNameFor(user, { privacy: privacies.get(peerId), isMinor: isMinorOn(user, timeZone, now), anonymousRanking });
  };
}

// Podium, Clube 100% count and biggest evolution of a closed championship with peer names (GAM-19, GAM-55)
async function peersBlockOf(prisma, studentId, { challenge, frozen, evolution, timeZone, now }) {
  const ids = [...new Set([...frozen.rows.map((row) => row.studentId), ...evolution.map((badge) => badge.studentId)])];
  const nameOf = peerNamer(studentId, await peopleOf(prisma, ids), { anonymousRanking: challenge.anonymousRanking, timeZone, now });
  const classified = frozen.rows.map((row) => ({ displayName: nameOf(row.studentId), position: row.position, average: row.average, isMe: row.studentId === studentId }));
  const winner = evolution[0];
  return {
    podium: podiumFrom(classified).podium?.map(({ displayName, position, average, isMe }) => ({ displayName, position, average, isMe })) ?? null,
    club100: classified.filter((row) => row.average !== null && row.average >= FULL_SCORE).length,
    biggestEvolution: winner ? { displayName: nameOf(winner.studentId), before: winner.detail?.before ?? null, after: winner.detail?.after ?? null } : null,
  };
}

// Newest seal of the student in the championship: a championship seal first (no Pódio with visibility off), else a Sequência or Marco of its weeks
function newSealOf(championshipSeals, studentSeals, visibility) {
  const shown = championshipSeals.filter((badge) => !(badge.type === BadgeType.PODIUM && visibility === ChallengeVisibility.OFF));
  const championshipSeal = CHAMPIONSHIP_SEAL_ORDER.map((type) => shown.find((badge) => badge.type === type)).find(Boolean);
  const latest = [...studentSeals].sort((a, b) => b.weekStart.getTime() - a.weekStart.getTime() || (b.level ?? 0) - (a.level ?? 0))[0];
  const seal = championshipSeal ?? latest;
  return seal ? { type: seal.type, level: seal.level ?? null } : null;
}

// Seals of a championship: every student's championship seals, and the student's Sequência and Marco earned in its weeks (AD-070)
async function sealsOfChampionship(prisma, studentId, challenge) {
  const [championshipSeals, studentSeals] = await Promise.all([
    prisma.consistencyBadge.findMany({ where: { challengeId: challenge.id } }),
    prisma.consistencyBadge.findMany({
      where: { studentId, challengeId: null, weekStart: { gte: challenge.startDate, lte: lastMondayOf(challenge) } },
    }),
  ]);
  return { championshipSeals, studentSeals };
}

// Closed championship moment with the visibility, the consent, the anonymous ranking and the minors rule applied (GAM-19, GAM-49, GAM-52 to GAM-56)
async function championshipMomentOf(prisma, studentId, challenge, { user, weeks, now }) {
  const config = await getConfig(prisma, challenge.trainerId, now);
  const visibility = effectiveVisibility(challenge.visibility, isMinorOn(user, config.timeZone, now));
  const [frozen, seals] = await Promise.all([frozenStandings(prisma, challenge), sealsOfChampionship(prisma, studentId, challenge)]);
  const own = [...frozen.rows, ...frozen.entering].find((row) => row.studentId === studentId);
  const figures = visibleFigures({ position: own?.position ?? null, total: frozen.rows.length, faixa: own?.faixa ?? null, average: own?.average ?? null }, visibility);
  const evolution = seals.championshipSeals.filter((badge) => badge.type === BadgeType.BIGGEST_EVOLUTION);
  const peers = visibility === ChallengeVisibility.FULL
    ? await peersBlockOf(prisma, studentId, { challenge, frozen, evolution, timeZone: config.timeZone, now })
    : { podium: null, club100: null, biggestEvolution: null };
  const mondays = mondayKeysOf(challenge);
  const streak = streakOf(weeks);
  return {
    kind: MomentKind.CHAMPIONSHIP_CLOSED,
    key: championshipKeyOf(challenge.id),
    challengeId: challenge.id,
    name: challenge.name,
    period: { startDate: formatDateOnly(challenge.startDate), endDate: formatDateOnly(challenge.endDate) },
    visibility,
    position: figures.position,
    faixa: figures.faixa,
    average: figures.average,
    weeks100: own?.weeks100 ?? 0,
    weeksTotal: challenge.weeks,
    streak,
    jokersUsed: weeks.filter((week) => week.jokerUsed && mondays.has(week.weekStart)).length,
    newSeal: config.badgesEnabled ? newSealOf(seals.championshipSeals.filter((badge) => badge.studentId === studentId), seals.studentSeals, visibility) : null,
    nextBadge: config.badgesEnabled ? nextBadge(streak, weeksAt100Total(weeks)) : null,
    ...peers,
    shareEnabled: config.badgesEnabled && visibility === ChallengeVisibility.FULL,
  };
}

// Status and score of a stored week in the championship, rescored with its rule when it has one
function championshipWeekOf(row, scoring, entry) {
  return scoring ? rescoreClosedWeek(row, scoring, entry) : { status: row.status, score: row.score };
}

// Valid championship weeks of the student up to the closed week, rescored with the championship weights, from the entry (CAMP-17)
async function countedChampionshipWeeks(prisma, studentId, challenge, link, weekStartDate) {
  const [participant, rows] = await Promise.all([
    prisma.challengeParticipant.findUnique({ where: { challengeId_studentId: { challengeId: challenge.id, studentId } } }),
    prisma.consistencyWeeklyResult.findMany({
      where: { trainerId: challenge.trainerId, studentId, weekStart: { gte: challenge.startDate, lte: weekStartDate } },
    }),
  ]);
  const entry = entryInstantOf(participant, challenge);
  const scoring = championshipScoring(challenge);
  const counted = [];
  for (const row of rows) {
    const startInstant = weekBounds(civilOf(row.weekStart), await ruleForWeek(prisma, challenge.trainerId, civilOf(row.weekStart))).startInstant;
    if (!weekCountsFrom(startInstant, entry)) continue;
    const week = championshipWeekOf(row, scoring, { linkedAt: link.createdAt, weekStartInstant: startInstant });
    if (week.status === WeekStatus.VALID) counted.push({ weekStart: row.weekStart, score: week.score });
  }
  return counted;
}

// Highlighted championship average before and after the closed week, only when its visibility shows the average (GAM-17, AD-068)
async function highlightBlockOf(prisma, studentId, { highlighted, link, user, config, weekStartDate, now }) {
  const visibility = effectiveVisibility(highlighted.visibility, isMinorOn(user, config.timeZone, now));
  const base = { challengeId: highlighted.id, name: highlighted.name, visibility, before: null, after: null };
  if (visibility !== ChallengeVisibility.FULL) return base;
  const counted = await countedChampionshipWeeks(prisma, studentId, highlighted, link, weekStartDate);
  const before = counted.filter((week) => week.weekStart.getTime() < weekStartDate.getTime()).map((week) => week.score);
  return { ...base, before: numberOrNull(liveAverage(before, null)), after: numberOrNull(liveAverage(counted.map((week) => week.score), null)) };
}

// Whether the closed week is one of the highlighted championship's weeks
function holdsWeek(challenge, weekStartDate) {
  return challenge !== null && weekStartDate >= challenge.startDate && weekStartDate <= lastMondayOf(challenge);
}

// "Semana N": the week of the highlighted championship, else of the team season, else null
async function weekNumberOf(prisma, row, highlight) {
  if (highlight) return Math.round((row.weekStart.getTime() - highlight.startDate.getTime()) / MS_PER_WEEK) + 1;
  if (!row.seasonId) return null;
  const season = await prisma.consistencySeason.findUnique({ where: { id: row.seasonId } });
  return season ? Math.round((row.weekStart.getTime() - season.startWeek.getTime()) / MS_PER_WEEK) + 1 : null;
}

// Targets of the week after the closed one (the running week)
async function nextTargetOf(prisma, trainerId, studentId, weekStartDate) {
  const targets = await materializeTargets(prisma, trainerId, civilOf(new Date(weekStartDate.getTime() + MS_PER_WEEK)), [studentId]);
  return targets.get(studentId) ?? null;
}

// Closed week moment: percent and pillars with the highlighted championship weights when it holds the week, else the general ones (GAM-15 to GAM-17, AD-063)
async function weekMomentOf(prisma, studentId, row, ctx) {
  const highlight = holdsWeek(ctx.highlighted, row.weekStart) ? ctx.highlighted : null;
  const championshipRule = highlight ? championshipScoring(highlight) : null;
  const scoring = championshipRule ?? await ruleForWeek(prisma, row.trainerId, civilOf(row.weekStart));
  const week = championshipWeekOf(row, championshipRule, { linkedAt: ctx.link.createdAt });
  const block = weekBlockOf({ status: row.status, partial: week.score, pillars: row.pillars }, scoring, null);
  const weekKey = formatDateOnly(row.weekStart);
  return {
    kind: MomentKind.WEEK_CLOSED,
    key: weekKeyOf(row.trainerId, row.weekStart),
    weekStart: weekKey,
    weekNumber: await weekNumberOf(prisma, row, highlight),
    closedAt: ctx.closedAt,
    status: row.status,
    score: block.score,
    pillars: block.pillars,
    jokerUsed: Boolean(ctx.weeks.find((entry) => entry.weekStart === weekKey)?.jokerUsed),
    streak: streakOf(ctx.weeks),
    nextTarget: await nextTargetOf(prisma, row.trainerId, studentId, row.weekStart),
    highlight: highlight ? await highlightBlockOf(prisma, studentId, { ...ctx, highlighted: highlight, weekStartDate: row.weekStart }) : null,
    shareEnabled: ctx.config.badgesEnabled,
  };
}

// Last closed week of the home trainer not seen yet and not replaced by a championship that closed with it, or null (GAM-15, GAM-18)
async function pendingWeekOf(prisma, studentId, { links, closed, acks, user, weeks, now }) {
  if (links.length === 0) return null;
  const { highlighted, link, config } = await homeContextOf(prisma, studentId, links, now);
  const lastClose = await prisma.consistencyWeekClose.findFirst({
    where: { trainerId: link.trainerId, closedAt: { lte: now } },
    orderBy: { weekStart: 'desc' },
  });
  if (!lastClose || acks.has(weekKeyOf(link.trainerId, lastClose.weekStart))) return null;
  if (closed.some((challenge) => lastMondayOf(challenge).getTime() === lastClose.weekStart.getTime())) return null;
  const row = await prisma.consistencyWeeklyResult.findUnique({
    where: { trainerId_studentId_weekStart: { trainerId: link.trainerId, studentId, weekStart: lastClose.weekStart } },
  });
  if (!row || row.status === WeekStatus.NEUTRAL) return null;
  return weekMomentOf(prisma, studentId, row, { highlighted, link, config, user, weeks, now, closedAt: lastClose.closedAt });
}

/**
 * Moments the student has not seen: each closed championship (name order) and, unless one closed with it, the last closed week of the home trainer (GAM-15 to GAM-19, GAM-50).
 *
 * @param {object} prisma
 * @param {string} studentId - User.id
 * @param {Date} [now]
 * @returns {Promise<object[]>} championship_closed moments first, then the week_closed one
 */
export async function getPendingMoments(prisma, studentId, now = new Date()) {
  const [user, ackRows, history, links, closed] = await Promise.all([
    prisma.user.findUnique({ where: { id: studentId }, select: USER_SELECT }),
    prisma.consistencyMomentAck.findMany({ where: { studentId }, select: { momentKey: true } }),
    historyOf(prisma, [studentId]),
    activeLinksOf(prisma, studentId),
    closedChampionshipsOf(prisma, studentId, now),
  ]);
  const acks = new Set(ackRows.map((row) => row.momentKey));
  const weeks = history.get(studentId) ?? [];
  const pending = closed
    .filter((challenge) => !acks.has(championshipKeyOf(challenge.id)))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base' }));
  const championships = [];
  for (const challenge of pending) championships.push(await championshipMomentOf(prisma, studentId, challenge, { user, weeks, now }));
  const week = await pendingWeekOf(prisma, studentId, { links, closed, acks, user, weeks, now });
  return week ? [...championships, week] : championships;
}

// 400 for a moment key of no known kind
function invalidMoment() {
  return new AppError({
    httpStatus: 400,
    error: ConsistencyErrorCode.MOMENT_INVALID,
    messageCode: ConsistencyMessageCode.MOMENT_INVALID,
    message: 'Invalid consistency moment',
  });
}

/**
 * Records that the student saw a moment; repeating it changes nothing.
 *
 * @param {object} prisma
 * @param {string} studentId - User.id
 * @param {string} key - moment key as getPendingMoments returns it
 * @param {Date} [now]
 * @returns {Promise<void>}
 */
export async function ackMoment(prisma, studentId, key, now = new Date()) {
  const kind = typeof key === 'string' ? key.split(':')[0] : null;
  if (!momentKindValues.includes(kind) || key.length === kind.length + 1) throw invalidMoment();
  await prisma.consistencyMomentAck.upsert({
    where: { studentId_momentKey: { studentId, momentKey: key } },
    create: { studentId, momentKey: key, seenAt: now },
    update: {},
  });
}
