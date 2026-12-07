// Local-dev championships: students of the main dev trainer in every state the student
// app's championship screens show (no championship, pending privacy, leader, anonymous,
// minor, restarting, several championships) plus filler peers so the standings paginate.
//
// Runs inside dev-seed.js or standalone: `npm run db:seed:championship`. A rerun replaces
// only its own rows (its campeonato.* students and its championships, found by name);
// nothing else is deleted. REFUSES to run when NODE_ENV=production or DATABASE_URL is non-local.

import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import prismaClient from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';

import {
  CHAMPIONSHIP_ACCOUNTS,
  CHAMPIONSHIP_EVENTS,
  CHAMPIONSHIP_PEERS,
  CHAMPIONSHIP_PEER_EVENTS,
  CHAMPIONSHIP_PEER_PATTERNS,
  CHAMPIONSHIP_SEED,
  TRAINER,
} from './dev-seed-data.js';
import { ChallengeFormat, ChallengeOwnerType, ChallengeParticipantMode } from '../../src/constants/challenge.js';
import {
  AppearAs,
  CONSISTENCY_PRIVACY_TERM_VERSION,
  DEFAULT_CONFIG,
  Pillar,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';
import { TrainingCategory, TrainingStatus, WeekDays, WorkoutSessionStatus } from '../../src/constants/training.js';
import { weeksSpan } from '../../src/helpers/challenge-weeks.js';
import { scoreWeek } from '../../src/helpers/consistency-math.js';
import { weekBounds, weekStartFor } from '../../src/helpers/consistency-week.js';
import { formatDateOnly, zonedWallClockToInstant } from '../../src/helpers/date-helpers.js';
import { hashPassword } from '../../src/helpers/password.js';
import { computeChallengeStandings } from '../../src/services/challenge-consistency-service.js';
import { getConfig, ruleForWeek } from '../../src/services/consistency-config-service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const SESSION_HOUR = 10;
const SESSION_SECONDS = 50 * 60;
const AVATAR_EVERY = 3;
const APPEAR_AS_CYCLE = Object.freeze([AppearAs.NAME, AppearAs.ANONYMOUS, AppearAs.NAME, AppearAs.PENDING]);
const STRENGTH_DAYS = Object.freeze([WeekDays.MONDAY, WeekDays.WEDNESDAY, WeekDays.FRIDAY]);
const STRENGTH_DAY_OFFSETS = Object.freeze([0, 2, 4]);
const CARDIO_DAY_OFFSET = 5;
const PAUSED = 'paused';
const NEUTRAL = 'neutral';
const SCORING = Object.freeze({ weights: { ...DEFAULT_CONFIG.weights }, activePillars: [...DEFAULT_CONFIG.activePillars] });

// E-mail of a seeded student
function emailOf(key) {
  return `${CHAMPIONSHIP_SEED.emailPrefix}${key}@${CHAMPIONSHIP_SEED.emailDomain}`;
}

// Midnight-UTC Date of a civil date
function dbDateOf({ year, month, day }) {
  return new Date(Date.UTC(year, month - 1, day));
}

// Civil date of a @db.Date value
function civilOf(date) {
  return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate() };
}

// Monday `weeks` weeks after (or before, when negative) a Monday
function mondayPlus(monday, weeks) {
  return new Date(monday.getTime() + weeks * WEEK_MS);
}

// Placeholder photo URL (stored as a full URL, which the board returns as-is)
function avatarUrlOf(index) {
  return `https://i.pravatar.cc/300?img=${index}`;
}

// Every student the seed owns: the named accounts and the peers, each with its weeks and championships
function seedStudents() {
  const peers = CHAMPIONSHIP_PEERS.map(([pattern, firstName, lastName], index) => ({
    key: `peer${index + 1}`,
    firstName,
    lastName,
    gender: index % 2 === 0 ? 'female' : 'male',
    birthDate: `${1985 + (index % 15)}-${String((index % 12) + 1).padStart(2, '0')}-10`,
    appearAs: APPEAR_AS_CYCLE[index % APPEAR_AS_CYCLE.length],
    avatar: index % AVATAR_EVERY === 0 ? null : index + 1,
    events: ['active', ...Object.keys(CHAMPIONSHIP_PEER_EVENTS).filter((event) => CHAMPIONSHIP_PEER_EVENTS[event].includes(index))],
    ...CHAMPIONSHIP_PEER_PATTERNS[pattern],
  }));
  return [...CHAMPIONSHIP_ACCOUNTS, ...peers];
}

// Weeks the student had in the finished championship: its own list, else its active weeks plus the first one again
function finishedWeeksOf(student) {
  return student.finished ?? [...student.weeks, student.weeks[0]];
}

// Deletes the seed's own championships and the data of its students with the trainer; keeps the users themselves
async function removePreviousRun(prisma, trainerId) {
  await prisma.challenge.deleteMany({ where: { trainerId, name: { in: Object.values(CHAMPIONSHIP_EVENTS).map((event) => event.name) } } });
  const users = await prisma.user.findMany({ where: { email: { in: seedStudents().map((student) => emailOf(student.key)) } }, select: { id: true } });
  const studentIds = users.map((user) => user.id);
  if (studentIds.length === 0) return;
  const byStudent = { trainerId, studentId: { in: studentIds } };
  await prisma.consistencyWeeklyResult.deleteMany({ where: byStudent });
  await prisma.consistencyWeeklyTarget.deleteMany({ where: byStudent });
  await prisma.consistencyWeekPause.deleteMany({ where: byStudent });
  await prisma.consistencyPrivacyPref.deleteMany({ where: { studentId: { in: studentIds } } });
  await prisma.workoutSession.deleteMany({ where: { userId: { in: studentIds }, training: { trainingProtocol: { trainerId } } } });
  await prisma.trainingProtocol.deleteMany({ where: { trainerId, assigneeId: { in: studentIds }, name: CHAMPIONSHIP_SEED.protocolName } });
}

// Creates or refreshes the student user and its link to the trainer, made long before every championship
async function upsertStudent(prisma, student, { trainerId, passwordHash, linkedAt }) {
  const profile = {
    firstName: student.firstName,
    lastName: student.lastName,
    gender: student.gender,
    birthDate: new Date(student.birthDate),
    avatarUrl: student.avatar ? avatarUrlOf(student.avatar) : null,
    status: 'active',
  };
  const user = await prisma.user.upsert({
    where: { email: emailOf(student.key) },
    create: { email: emailOf(student.key), passwordHash, roles: [], ...profile },
    update: { passwordHash, ...profile },
  });
  await prisma.trainerStudent.upsert({
    where: { trainerId_studentId: { trainerId, studentId: user.id } },
    create: { trainerId, studentId: user.id, createdAt: linkedAt },
    update: { activeOnPlan: true, createdAt: linkedAt },
  });
  return { ...student, id: user.id };
}

// Stores the student's privacy choice under the current term; pending means no stored choice
async function storePrivacy(prisma, student, now) {
  if (student.appearAs === AppearAs.PENDING) return;
  await prisma.consistencyPrivacyPref.create({
    data: { studentId: student.id, appearAs: student.appearAs, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: now },
  });
}

// Training plan of a seeded student: three strength days and a Saturday cardio, valid since the link
async function createProtocol(prisma, student, { trainerId, linkedAt }) {
  const strength = STRENGTH_DAYS.map((weekDay, order) => ({
    name: `Treino ${String.fromCharCode(65 + order)}`, category: TrainingCategory.STRENGTH, weekDay, order, createdAt: linkedAt,
  }));
  const cardio = { name: 'Cardio', category: TrainingCategory.CARDIO, weekDay: WeekDays.SATURDAY, order: STRENGTH_DAYS.length, createdAt: linkedAt };
  const protocol = await prisma.trainingProtocol.create({
    data: {
      assigneeId: student.id,
      trainerId,
      name: CHAMPIONSHIP_SEED.protocolName,
      status: TrainingStatus.ACTIVE,
      startDate: dbDateOf(civilOf(linkedAt)),
      createdAt: linkedAt,
      trainings: { create: [...strength, cardio] },
    },
    include: { trainings: { orderBy: { order: 'asc' } } },
  });
  return { strength: protocol.trainings.filter((t) => t.category === TrainingCategory.STRENGTH), cardio: protocol.trainings.find((t) => t.category === TrainingCategory.CARDIO) };
}

// Target, pillar counts and stored status of one closed week pattern
function closedWeekOf(pattern) {
  const target = pattern === NEUTRAL ? { workouts: 0, cardio: 0 } : CHAMPIONSHIP_SEED.target;
  const done = Array.isArray(pattern) ? { workouts: pattern[0], cardio: pattern[1] } : { workouts: 0, cardio: 0 };
  const pillars = {
    [Pillar.WORKOUTS]: { expected: target.workouts, done: done.workouts },
    [Pillar.CARDIO]: { expected: target.cardio, done: done.cardio },
  };
  if (pattern === PAUSED) return { target, pillars, status: WeekStatus.PAUSED, score: null };
  const score = scoreWeek({ expected: target, done, weights: SCORING.weights, activePillars: SCORING.activePillars });
  return { target, pillars, status: score === null ? WeekStatus.NEUTRAL : WeekStatus.VALID, score };
}

// Weekly target rows (one per tracked pillar) of a student for a Monday
function targetRows(trainerId, studentId, weekStart, target) {
  return [Pillar.WORKOUTS, Pillar.CARDIO].map((pillar) => ({ trainerId, studentId, weekStart, pillar, expected: target[pillar] }));
}

// Stores the closed weeks of a student (result plus frozen targets), each closed at its rule's close instant
async function storeClosedWeeks(prisma, { trainerId, studentId, firstMonday, patterns }) {
  for (const [index, pattern] of patterns.entries()) {
    const weekStart = mondayPlus(firstMonday, index);
    const rule = await ruleForWeek(prisma, trainerId, civilOf(weekStart));
    const week = closedWeekOf(pattern);
    await prisma.consistencyWeeklyTarget.createMany({ data: targetRows(trainerId, studentId, weekStart, week.target) });
    await prisma.consistencyWeeklyResult.create({
      data: {
        trainerId, studentId, seasonId: null, weekStart, status: week.status, score: week.score,
        pillars: week.pillars, weights: rule.weights, closedAt: weekBounds(civilOf(weekStart), rule).closeInstant,
      },
    });
  }
}

// Completed sessions of the running week so far: the strength days then Saturday's cardio, none in the future
function liveSessionsOf(pattern, plan, { currentMonday, timeZone, now }) {
  const at = (offset) => zonedWallClockToInstant(civilOf(new Date(currentMonday.getTime() + offset * DAY_MS)), timeZone, SESSION_HOUR);
  const strength = STRENGTH_DAY_OFFSETS.slice(0, pattern[0]).map((offset, index) => ({ training: plan.strength[index], finishedAt: at(offset) }));
  const cardio = pattern[1] > 0 ? [{ training: plan.cardio, finishedAt: at(CARDIO_DAY_OFFSET) }] : [];
  return [...strength, ...cardio].filter((session) => session.finishedAt.getTime() <= now.getTime());
}

// Running week of a student: its frozen target, the pause or the sessions done so far
async function storeLiveWeek(prisma, student, plan, ctx) {
  const { trainerId, currentMonday } = ctx;
  const target = student.live === NEUTRAL ? { workouts: 0, cardio: 0 } : CHAMPIONSHIP_SEED.target;
  await prisma.consistencyWeeklyTarget.createMany({ data: targetRows(trainerId, student.id, currentMonday, target) });
  if (student.live === PAUSED) {
    await prisma.consistencyWeekPause.create({ data: { trainerId, studentId: student.id, weekStart: currentMonday, reason: 'Viagem (dev seed)' } });
    return;
  }
  if (!Array.isArray(student.live)) return;
  const sessions = liveSessionsOf(student.live, plan, ctx);
  await prisma.workoutSession.createMany({
    data: sessions.map(({ training, finishedAt }) => ({
      trainingId: training.id, userId: student.id, status: WorkoutSessionStatus.COMPLETED,
      startedAt: new Date(finishedAt.getTime() - SESSION_SECONDS * 1000), finishedAt, durationSeconds: SESSION_SECONDS,
    })),
  });
}

// Every week the student lived: before the active championship, the finished one, the active one and the running week
async function storeStudentWeeks(prisma, student, ctx) {
  const { trainerId, activeStart, finishedStart } = ctx;
  const plan = await createProtocol(prisma, student, { trainerId, linkedAt: ctx.linkedAt });
  if (!student.weeks) return;
  if (student.events.includes('finished')) {
    await storeClosedWeeks(prisma, { trainerId, studentId: student.id, firstMonday: finishedStart, patterns: finishedWeeksOf(student) });
  }
  if (student.before) {
    await storeClosedWeeks(prisma, { trainerId, studentId: student.id, firstMonday: mondayPlus(activeStart, -student.before.length), patterns: student.before });
  }
  await storeClosedWeeks(prisma, { trainerId, studentId: student.id, firstMonday: activeStart, patterns: student.weeks });
  await storeLiveWeek(prisma, student, plan, ctx);
}

// Start Monday of each championship: the active one began 3 weeks ago, the finished one ended before it, the scheduled one starts in 2 weeks
function startMondaysOf(currentMonday) {
  const active = mondayPlus(currentMonday, -3);
  return {
    active,
    restricted: active,
    finished: mondayPlus(active, -(CHAMPIONSHIP_EVENTS.finished.weeks + 2)),
    scheduled: mondayPlus(currentMonday, 2),
  };
}

// Creates one weekly championship with its explicit participants, who joined before its first week
async function createChampionship(prisma, { trainerId, event, startMonday, students, now }) {
  const joinedAt = new Date(Math.min(startMonday.getTime() - 2 * DAY_MS, now.getTime()));
  return prisma.challenge.create({
    data: {
      trainerId,
      name: event.name,
      description: event.description,
      format: ChallengeFormat.WEEKS,
      ownerType: ChallengeOwnerType.TRAINER,
      participantMode: ChallengeParticipantMode.EXPLICIT,
      weeks: event.weeks,
      minPodiumWeeks: event.minPodiumWeeks,
      visibility: event.visibility,
      weights: SCORING.weights,
      activePillars: SCORING.activePillars,
      createdAt: joinedAt,
      ...weeksSpan({ startWeek: formatDateOnly(startMonday), weeks: event.weeks }),
      participants: { create: students.map((student) => ({ studentId: student.id, createdAt: joinedAt })) },
    },
  });
}

// Closes the finished championship as the close job does: standings frozen right after its last week closed
async function freezeChampionship(prisma, challenge) {
  const lastMonday = civilOf(mondayPlus(challenge.startDate, challenge.weeks - 1));
  const rule = await ruleForWeek(prisma, challenge.trainerId, lastMonday);
  const closedAt = new Date(weekBounds(lastMonday, rule).closeInstant.getTime() + 60 * 1000);
  const { rows, entering } = await computeChallengeStandings(prisma, challenge, closedAt);
  await prisma.challengeConsistencyStanding.createMany({
    data: [...rows, ...entering].map((row) => ({
      challengeId: challenge.id, studentId: row.studentId, position: row.eligible ? row.position : null, eligible: row.eligible,
      average: row.average, validWeeks: row.validWeeks, weeks100: row.weeksAt100, streak: row.streak, frozenAt: closedAt,
    })),
  });
  await prisma.challenge.update({ where: { id: challenge.id }, data: { closedAt } });
}

// Creates the four championships with their participants and freezes the finished one
async function createChampionships(prisma, students, { trainerId, mondays, now }) {
  const created = {};
  for (const [key, event] of Object.entries(CHAMPIONSHIP_EVENTS)) {
    const participants = students.filter((student) => student.events.includes(key));
    created[key] = await createChampionship(prisma, { trainerId, event, startMonday: mondays[key], students: participants, now });
  }
  await freezeChampionship(prisma, created.finished);
  return created;
}

/**
 * Seeds the championship students of the dev trainer and their championships; a rerun replaces only the seed's own rows.
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, passwordHash: string, now?: Date }} args - trainerId is Trainer.id of TRAINER
 * @returns {Promise<{ emails: string[], championships: Record<string, string> }>} championship ids by role
 */
export async function seedChampionship(prisma, { trainerId, passwordHash, now = new Date() }) {
  const { timeZone } = await getConfig(prisma, trainerId, now);
  const currentMonday = dbDateOf(weekStartFor(now, timeZone));
  const mondays = startMondaysOf(currentMonday);
  const linkedAt = new Date(now.getTime() - CHAMPIONSHIP_SEED.linkedDaysAgo * DAY_MS);
  await removePreviousRun(prisma, trainerId);
  const ctx = { trainerId, timeZone, now, currentMonday, linkedAt, activeStart: mondays.active, finishedStart: mondays.finished };
  const students = [];
  for (const student of seedStudents()) {
    const stored = await upsertStudent(prisma, student, { trainerId, passwordHash, linkedAt });
    await storePrivacy(prisma, stored, now);
    await storeStudentWeeks(prisma, stored, ctx);
    students.push(stored);
  }
  const created = await createChampionships(prisma, students, { trainerId, mondays, now });
  return {
    emails: students.map((student) => emailOf(student.key)),
    championships: Object.fromEntries(Object.entries(created).map(([key, challenge]) => [key, challenge.id])),
  };
}

// Exits when the environment is production or the database is not local (same guardrails as dev-seed.js)
function refuseUnsafeEnvironment(env) {
  if (env.NODE_ENV === 'production') {
    console.error('refusing to run championship seed in production');
    process.exit(1);
  }
  if (!/(?:localhost|127\.0\.0\.1)(?::\d+)?\//.test(env.DATABASE_URL ?? '')) {
    console.error(`refusing to run championship seed against non-local DATABASE_URL: ${env.DATABASE_URL || '(unset)'}`);
    process.exit(1);
  }
}

// Standalone run: finds the dev trainer of dev-seed.js and seeds the championships for it
async function runStandalone() {
  refuseUnsafeEnvironment(process.env);
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const prisma = new prismaClient.PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const trainerUser = await prisma.user.findUnique({ where: { email: TRAINER.email }, include: { trainer: true } });
    if (!trainerUser?.trainer) throw new Error(`Dev trainer "${TRAINER.email}" not found: run \`npm run db:seed:dev\` first.`);
    const summary = await seedChampionship(prisma, { trainerId: trainerUser.trainer.id, passwordHash: hashPassword(CHAMPIONSHIP_SEED.password) });
    console.log(`Championship seed complete: ${summary.emails.length} students (${CHAMPIONSHIP_SEED.emailPrefix}*@${CHAMPIONSHIP_SEED.emailDomain} / ${CHAMPIONSHIP_SEED.password})`);
    for (const [role, id] of Object.entries(summary.championships)) console.log(`  ✓ ${role}: ${id}`);
  } catch (error) {
    console.error('championship seed failed:', error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runStandalone();
}
