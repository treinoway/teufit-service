import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { setupApp } from '../helpers/setup-app.js';
import { signupVerified } from '../helpers/signup-user.js';
import { prisma } from '../../src/db.js';
import { weekStartFor } from '../../src/helpers/consistency-week.js';
import { closeDueWeeks } from '../../src/services/consistency-close-service.js';
import { closeDueChallenges } from '../../src/services/challenge-close-service.js';
import { historyOf } from '../../src/services/consistency-student-history-service.js';
import { jokerState, streakOf } from '../../src/helpers/consistency-streak.js';
import { BadgeType, DEFAULT_CONFIG, Pillar, StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';
import { ChallengeFormat, ChallengeParticipantMode } from '../../src/constants/challenge.js';
import { TrainingCategory, TrainingStatus, WeekDays, WorkoutSessionStatus } from '../../src/constants/training.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

// Monday 2030-01-07; the default rule closes on Sunday 21:00 in São Paulo (Monday 00:00Z)
const WEEK_1 = new Date(Date.UTC(2030, 0, 7));
const WEEK_2 = new Date(Date.UTC(2030, 0, 14));
const PROTOCOL_START = new Date(Date.UTC(2030, 0, 1));
const BEFORE_MONDAY = new Date('2030-01-06T15:00:00.000Z');
const INSIDE_WEEK_1 = new Date('2030-01-09T12:00:00.000Z');
const INSIDE_WEEK_2 = new Date('2030-01-16T12:00:00.000Z');
const AFTER_CLOSE_1 = new Date('2030-01-14T01:00:00.000Z');
const AFTER_CLOSE_2 = new Date('2030-01-21T01:00:00.000Z');
const MS_PER_WEEK = 7 * 86400000;
// Workouts weigh 90 and cardio 10: two workouts without the cardio score 90
const NINETY_RULE = Object.freeze({
  weights: { [Pillar.WORKOUTS]: 90, [Pillar.DIET]: 0, [Pillar.CARDIO]: 10, [Pillar.FEEDBACK]: 0, [Pillar.HYDRATION]: 0 },
  activePillars: [Pillar.WORKOUTS, Pillar.CARDIO],
  closeWeekday: 0,
  closeHour: 21,
  timeZone: 'America/Sao_Paulo',
});
const TRAININGS = [
  { category: TrainingCategory.STRENGTH, weekDay: WeekDays.MONDAY },
  { category: TrainingCategory.FUNCTIONAL, weekDay: WeekDays.WEDNESDAY },
  { category: TrainingCategory.CARDIO, weekDay: null },
];

let counter = 0;

// Creates a user with a unique email
function createUser(prefix, data = {}) {
  counter += 1;
  return prisma.user.create({ data: { email: `e2e+${prefix}-${Date.now()}-${counter}@example.com`, roles: [], ...data } });
}

// Creates a trainer (and its user)
async function createTrainer() {
  const user = await createUser('gam-trainer');
  return prisma.trainer.create({ data: { userId: user.id } });
}

// Trainer with an active season of the given weeks starting at WEEK_1
async function createTrainerWithSeason(weeks = 3) {
  const trainer = await createTrainer();
  await prisma.consistencySeason.create({ data: { trainerId: trainer.id, number: 1, startWeek: WEEK_1, weeks } });
  return trainer;
}

// Scoring rule of the trainer in force from WEEK_1
function createRule(trainerId, rule) {
  return prisma.consistencyScoringRule.create({ data: { trainerId, effectiveFrom: WEEK_1, ...rule } });
}

// Student linked to the trainer before WEEK_1 with a 2 workouts + 1 cardio plan; returns the strength training id
async function createLinkedStudent(trainerId) {
  const user = await createUser('gam-student');
  await prisma.trainerStudent.create({ data: { trainerId, studentId: user.id, createdAt: BEFORE_MONDAY } });
  const protocol = await prisma.trainingProtocol.create({
    data: {
      trainerId,
      assigneeId: user.id,
      name: 'Protocol',
      status: TrainingStatus.ACTIVE,
      startDate: PROTOCOL_START,
      createdAt: BEFORE_MONDAY,
      trainings: { create: TRAININGS.map((training) => ({ name: 'T', createdAt: BEFORE_MONDAY, ...training })) },
    },
    include: { trainings: true },
  });
  const strength = protocol.trainings.find((training) => training.category === TrainingCategory.STRENGTH);
  return { id: user.id, strengthId: strength.id };
}

// Two completed strength sessions of the student at the instant (workouts done, cardio missing)
async function completeTwoWorkouts(student, at) {
  for (let i = 0; i < 2; i += 1) {
    await prisma.workoutSession.create({
      data: { trainingId: student.strengthId, userId: student.id, status: WorkoutSessionStatus.COMPLETED, finishedAt: at },
    });
  }
}

// Stored result of the student for the week
function resultOf(studentId, weekStart) {
  return prisma.consistencyWeeklyResult.findFirst({ where: { studentId, weekStart } });
}

// Valid weeks at 100 stored with a trainer, on the consecutive Mondays before WEEK_1
function seedWeeksAt100(trainerId, studentId, count) {
  const data = Array.from({ length: count }, (_, index) => ({
    trainerId,
    studentId,
    weekStart: new Date(WEEK_1.getTime() - (index + 1) * MS_PER_WEEK),
    status: WeekStatus.VALID,
    score: 100,
    pillars: {},
    weights: {},
    closedAt: new Date(WEEK_1.getTime() - index * MS_PER_WEEK),
    streakThreshold: StreakThreshold.FULL,
  }));
  return prisma.consistencyWeeklyResult.createMany({ data });
}

// Championship of 4 weeks from WEEK_1 scoring workouts and cardio at 50 each; its last week (Monday 2030-01-28) closes on 2030-02-04 00:00Z
const CHAMPIONSHIP_WEEKS = 4;
const CHAMPIONSHIP_LAST_MONDAY = new Date(Date.UTC(2030, 0, 28));
const AFTER_CHAMPIONSHIP_CLOSE = new Date('2030-02-04T01:00:00.000Z');
const LINKED_LONG_AGO = new Date('2029-11-01T12:00:00.000Z');
const CHAMPIONSHIP_SCORING = Object.freeze({
  weights: { [Pillar.WORKOUTS]: 50, [Pillar.DIET]: 0, [Pillar.CARDIO]: 50, [Pillar.FEEDBACK]: 0, [Pillar.HYDRATION]: 0 },
  activePillars: [Pillar.WORKOUTS, Pillar.CARDIO],
});
// Stored counts and general-ranking score (workouts 30, cardio 15) of a week; the championship weights give 100, 88 and 72
const WEEK_AT_100 = Object.freeze({ pillars: { workouts: { expected: 2, done: 2 }, cardio: { expected: 2, done: 2 } }, score: 100 });
const WEEK_AT_88 = Object.freeze({ pillars: { workouts: { expected: 2, done: 2 }, cardio: { expected: 25, done: 19 } }, score: 92 });
const WEEK_AT_72 = Object.freeze({ pillars: { workouts: { expected: 2, done: 2 }, cardio: { expected: 25, done: 11 } }, score: 81.3333 });

// Student linked to the trainer long before the championship
async function createStudentOf(trainerId, firstName) {
  const user = await createUser('gam-champ-student', { firstName });
  await prisma.trainerStudent.create({ data: { trainerId, studentId: user.id, createdAt: LINKED_LONG_AGO } });
  return user;
}

// Stores a closed week of the student with the trainer, `offset` weeks from WEEK_1 (negative before the championship)
function storeWeek(trainerId, studentId, offset, week) {
  const weekStart = new Date(WEEK_1.getTime() + offset * MS_PER_WEEK);
  return prisma.consistencyWeeklyResult.create({
    data: {
      trainerId,
      studentId,
      weekStart,
      status: WeekStatus.VALID,
      score: week.score,
      pillars: week.pillars,
      weights: {},
      closedAt: new Date(weekStart.getTime() + MS_PER_WEEK),
    },
  });
}

// Ana at 100 in the 4 championship weeks without weeks before; Bia at 88 in them and at 72 in the 4 weeks before; last week closed
async function seedClosedChampionship({ cancelledAt = null } = {}) {
  const trainer = await createTrainer();
  const ana = await createStudentOf(trainer.id, 'Ana');
  const bia = await createStudentOf(trainer.id, 'Bia');
  for (let offset = 0; offset < CHAMPIONSHIP_WEEKS; offset += 1) {
    await storeWeek(trainer.id, ana.id, offset, WEEK_AT_100);
    await storeWeek(trainer.id, bia.id, offset, WEEK_AT_88);
    await storeWeek(trainer.id, bia.id, offset - CHAMPIONSHIP_WEEKS, WEEK_AT_72);
  }
  await prisma.consistencyWeekClose.create({
    data: { trainerId: trainer.id, weekStart: CHAMPIONSHIP_LAST_MONDAY, closedAt: AFTER_CLOSE_1, studentsCount: 2 },
  });
  const challenge = await prisma.challenge.create({
    data: {
      trainerId: trainer.id,
      name: 'Verão 2030',
      format: ChallengeFormat.WEEKS,
      weeks: CHAMPIONSHIP_WEEKS,
      minPodiumWeeks: 2,
      startDate: WEEK_1,
      endDate: new Date(CHAMPIONSHIP_LAST_MONDAY.getTime() + 6 * 86400000),
      participantMode: ChallengeParticipantMode.EXPLICIT,
      createdAt: LINKED_LONG_AGO,
      cancelledAt,
      ...CHAMPIONSHIP_SCORING,
      participants: { create: [ana.id, bia.id].map((studentId) => ({ studentId, createdAt: LINKED_LONG_AGO })) },
    },
  });
  return { ana, bia, challenge };
}

// Logger double
function createLogger() {
  return { info: vi.fn(), error: vi.fn() };
}

// Midnight-UTC Date of the Monday `offset` weeks from the current one, in the default trainer time zone
function mondayAt(offset) {
  const { year, month, day } = weekStartFor(new Date(), DEFAULT_CONFIG.timeZone);
  return new Date(Date.UTC(year, month - 1, day) + offset * MS_PER_WEEK);
}

// "YYYY-MM-DD" of a date-only value
function dateKey(date) {
  return date.toISOString().slice(0, 10);
}

// Trainer signed up through the API, with the bearer headers of the web
async function createTrainerWithToken(app) {
  counter += 1;
  const signup = await signupVerified(app, {
    method: 'POST',
    url: '/auth/signup',
    payload: { email: `trainer+gam-${Date.now()}-${counter}@example.com`, password: 'StrongPassw0rd!' },
  });
  const { user: { id: userId }, token: { accessToken } } = signup.json();
  const become = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: { authorization: `Bearer ${accessToken}` } });
  const trainer = await prisma.trainer.findUnique({ where: { userId }, select: { id: true } });
  await provisionTrainerPlan(trainer.id);
  return { trainerId: trainer.id, headers: { authorization: `Bearer ${become.json().token.accessToken}` } };
}

// Closed week of the student `offset` weeks from the current Monday, optionally saved by a joker
function storeLiveWeek(trainerId, studentId, offset, { score, jokerUsed = false, seasonId = null }) {
  const weekStart = mondayAt(offset);
  return prisma.consistencyWeeklyResult.create({
    data: {
      trainerId,
      studentId,
      seasonId,
      weekStart,
      status: WeekStatus.VALID,
      score,
      pillars: { workouts: { expected: 2, done: 2 }, cardio: { expected: 1, done: 1 } },
      weights: {},
      closedAt: mondayAt(offset + 1),
      streakThreshold: StreakThreshold.FULL,
      jokerUsed,
    },
  });
}

// Running season and championship from 2 Mondays ago: Ana at 100 in the first week and saved by a joker in the last one (after 4 weeks at 100 before), Bruno at 100 in both
async function seedRunningJoker(trainerId) {
  const linkedAt = mondayAt(-10);
  const ana = await createUser('gam-live-ana', { firstName: 'Ana', lastName: 'Souza' });
  const bruno = await createUser('gam-live-bruno', { firstName: 'Bruno', lastName: 'Melo' });
  for (const student of [ana, bruno]) await prisma.trainerStudent.create({ data: { trainerId, studentId: student.id, createdAt: linkedAt } });
  const season = await prisma.consistencySeason.create({ data: { trainerId, number: 1, startWeek: mondayAt(-2), weeks: 4 } });
  for (let offset = -6; offset <= -3; offset += 1) await storeLiveWeek(trainerId, ana.id, offset, { score: 100 });
  await storeLiveWeek(trainerId, ana.id, -2, { score: 100, seasonId: season.id });
  await storeLiveWeek(trainerId, ana.id, -1, { score: 70, jokerUsed: true, seasonId: season.id });
  await storeLiveWeek(trainerId, bruno.id, -2, { score: 100, seasonId: season.id });
  await storeLiveWeek(trainerId, bruno.id, -1, { score: 100, seasonId: season.id });
  await prisma.consistencyBadge.create({
    data: { studentId: ana.id, type: BadgeType.STREAK, level: 4, weekStart: mondayAt(-3), uniqueKey: 'streak:4:-', earnedAt: mondayAt(-2) },
  });
  const challenge = await prisma.challenge.create({
    data: {
      trainerId,
      name: 'Verão ao vivo',
      format: ChallengeFormat.WEEKS,
      weeks: 4,
      minPodiumWeeks: 1,
      startDate: mondayAt(-2),
      endDate: new Date(mondayAt(2).getTime() - 86400000),
      participantMode: ChallengeParticipantMode.EXPLICIT,
      createdAt: linkedAt,
      participants: { create: [ana.id, bruno.id].map((studentId) => ({ studentId, createdAt: linkedAt })) },
    },
  });
  return { ana, bruno, challenge };
}

e2eDescribe('consistency gamification', () => {
  let app;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  it('GAM-27 saves the streak threshold and the student features through the config route', async () => {
    const trainer = await createTrainerWithToken(app);
    const url = '/trainer/consistency-ranking/config';

    const defaults = await app.inject({ method: 'GET', url, headers: trainer.headers });
    expect(defaults.statusCode).toBe(200);
    expect(defaults.json()).toMatchObject({ streakThreshold: StreakThreshold.FULL, jokerEnabled: true, badgesEnabled: true, remindersEnabled: true });

    const features = { streakThreshold: StreakThreshold.HIGH, jokerEnabled: false, badgesEnabled: false, remindersEnabled: false };
    const saved = await app.inject({ method: 'PUT', url, headers: trainer.headers, payload: features });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject(features);
    const stored = await prisma.consistencyRankingConfig.findUnique({ where: { trainerId: trainer.trainerId } });
    expect(stored).toMatchObject(features);

    const legacy = await app.inject({ method: 'PUT', url, headers: trainer.headers, payload: { minPodiumWeeks: 2 } });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json()).toMatchObject({ ...features, minPodiumWeeks: 2 });
    expect((await app.inject({ method: 'GET', url, headers: trainer.headers })).json()).toMatchObject(features);

    const invalid = await app.inject({ method: 'PUT', url, headers: trainer.headers, payload: { streakThreshold: 90 } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toMatchObject({ error: expect.any(String), messageCode: expect.any(String), message: expect.any(String) });
    expect((await prisma.consistencyRankingConfig.findUnique({ where: { trainerId: trainer.trainerId } })).streakThreshold).toBe(StreakThreshold.HIGH);
  });

  it('GAM-26 returns jokerUsed on the team and championship rows', async () => {
    const trainer = await createTrainerWithToken(app);
    const { ana, bruno, challenge } = await seedRunningJoker(trainer.trainerId);

    const team = await app.inject({ method: 'GET', url: '/trainer/consistency-ranking/standings', headers: trainer.headers });
    const championship = await app.inject({ method: 'GET', url: `/trainer/challenges/${challenge.id}/consistency`, headers: trainer.headers });

    expect(team.statusCode).toBe(200);
    const teamJoker = Object.fromEntries(team.json().rows.map((row) => [row.studentId, row.jokerUsed]));
    expect(teamJoker).toEqual({ [ana.id]: true, [bruno.id]: false });
    expect(championship.statusCode).toBe(200);
    const championshipJoker = Object.fromEntries(championship.json().rows.map((row) => [row.studentId, row.jokerUsed]));
    expect(championshipJoker).toEqual({ [ana.id]: true, [bruno.id]: false });
  });

  it('GAM-24 GAM-25 returns the streak, the seals and the joker note on the student routes', async () => {
    const trainer = await createTrainerWithToken(app);
    const { ana, challenge } = await seedRunningJoker(trainer.trainerId);
    const headers = { authorization: `Bearer ${app.jwt.sign({ sub: ana.id, email: ana.email, roles: ana.roles, status: ana.status })}` };

    const overview = await app.inject({ method: 'GET', url: '/my/consistency-ranking', headers });
    const board = await app.inject({ method: 'GET', url: `/my/challenges/${challenge.id}/consistency`, headers });

    expect(overview.statusCode).toBe(200);
    expect(overview.json().streak).toEqual({
      weeks: 5,
      jokerHeld: 0,
      jokerUsedLastWeek: true,
      nextBadge: { type: BadgeType.STREAK, level: 12, current: 5, target: 12 },
    });
    expect(board.statusCode).toBe(200);
    const { me } = board.json();
    expect(me.jokerNote).toEqual({ week: 2, weekStart: dateKey(mondayAt(-1)) });
    expect(me.weekStrip.map((week) => week.jokerUsed)).toEqual([false, true, false, false]);
    expect(me.seals.earned).toEqual([
      { type: BadgeType.STREAK, level: 4, challengeId: null, challengeName: null, earnedAt: mondayAt(-2).toISOString() },
    ]);
    expect(me.seals.inProgress).toEqual([
      { type: BadgeType.STREAK, level: 12, current: 5, target: 12 },
      { type: BadgeType.MILESTONE, level: 10, current: 5, target: 10 },
    ]);
    expect(me.seals.locked).toEqual([
      { type: BadgeType.CHAMPIONSHIP_100 },
      { type: BadgeType.PODIUM },
      { type: BadgeType.BIGGEST_EVOLUTION },
    ]);
  });

  it('GAM-25 serves the seals on the overview of a student without an open championship', async () => {
    const trainer = await createTrainerWithToken(app);
    const carla = await createUser('gam-no-championship', { firstName: 'Carla', lastName: 'Dias' });
    await prisma.trainerStudent.create({ data: { trainerId: trainer.trainerId, studentId: carla.id, createdAt: mondayAt(-10) } });
    for (let offset = -4; offset <= -1; offset += 1) await storeLiveWeek(trainer.trainerId, carla.id, offset, { score: 100 });
    await prisma.consistencyBadge.create({
      data: { studentId: carla.id, type: BadgeType.STREAK, level: 4, weekStart: mondayAt(-1), uniqueKey: 'streak:4:-', earnedAt: mondayAt(0) },
    });
    const headers = { authorization: `Bearer ${app.jwt.sign({ sub: carla.id, email: carla.email, roles: carla.roles, status: carla.status })}` };

    const overview = await app.inject({ method: 'GET', url: '/my/consistency-ranking', headers });

    expect(overview.statusCode).toBe(200);
    expect(overview.json().highlight).toBeNull();
    expect(overview.json().seals).toEqual({
      earned: [{ type: BadgeType.STREAK, level: 4, challengeId: null, challengeName: null, earnedAt: mondayAt(0).toISOString() }],
      inProgress: [
        { type: BadgeType.STREAK, level: 12, current: 4, target: 12 },
        { type: BadgeType.MILESTONE, level: 10, current: 4, target: 10 },
      ],
      locked: [{ type: BadgeType.CHAMPIONSHIP_100 }, { type: BadgeType.PODIUM }, { type: BadgeType.BIGGEST_EVOLUTION }],
    });
  });

  it('GAM-01 applies the 85% threshold from the next close', async () => {
    const trainer = await createTrainerWithSeason();
    await createRule(trainer.id, NINETY_RULE);
    const student = await createLinkedStudent(trainer.id);
    await completeTwoWorkouts(student, INSIDE_WEEK_1);
    await closeDueWeeks(prisma, createLogger(), AFTER_CLOSE_1);

    await prisma.consistencyRankingConfig.create({ data: { trainerId: trainer.id, streakThreshold: StreakThreshold.HIGH } });
    await completeTwoWorkouts(student, INSIDE_WEEK_2);
    await closeDueWeeks(prisma, createLogger(), AFTER_CLOSE_2);

    const first = await resultOf(student.id, WEEK_1);
    const second = await resultOf(student.id, WEEK_2);
    expect(first.score.toNumber()).toBe(90);
    expect(second.score.toNumber()).toBe(90);
    expect(first.streakThreshold).toBe(StreakThreshold.FULL);
    expect(second.streakThreshold).toBe(StreakThreshold.HIGH);
    expect(first.jokerUsed).toBe(false);
    expect(second.jokerUsed).toBe(false);
    const history = await historyOf(prisma, [student.id]);
    expect(streakOf(history.get(student.id))).toBe(1);
  });

  it('GAM-48 keeps streak, milestones and the held joker across trainers', async () => {
    const previousTrainer = await createTrainer();
    const trainer = await createTrainerWithSeason();
    const student = await createLinkedStudent(trainer.id);
    await seedWeeksAt100(previousTrainer.id, student.id, 10);
    const before = await historyOf(prisma, [student.id]);
    expect(jokerState(before.get(student.id)).held).toBe(1);

    await completeTwoWorkouts(student, INSIDE_WEEK_1);
    await closeDueWeeks(prisma, createLogger(), AFTER_CLOSE_1);

    const closed = await resultOf(student.id, WEEK_1);
    expect(closed.trainerId).toBe(trainer.id);
    expect(closed.status).toBe(WeekStatus.VALID);
    expect(closed.score.toNumber()).toBeLessThan(StreakThreshold.FULL);
    expect(closed.jokerUsed).toBe(true);
    const after = await historyOf(prisma, [student.id]);
    expect(streakOf(after.get(student.id))).toBe(10);
    expect(jokerState(after.get(student.id)).held).toBe(0);
    const badges = await prisma.consistencyBadge.findMany({ where: { studentId: student.id }, orderBy: [{ type: 'asc' }, { level: 'asc' }] });
    expect(badges.map((badge) => [badge.type, badge.level, badge.challengeId])).toEqual([
      [BadgeType.MILESTONE, 10, null],
      [BadgeType.STREAK, 4, null],
    ]);
    expect(badges.every((badge) => badge.weekStart.getTime() === WEEK_1.getTime())).toBe(true);
  });
  it('GAM-08 awards the championship seals when the championship closes', async () => {
    const { ana, bia, challenge } = await seedClosedChampionship();

    await closeDueChallenges(prisma, createLogger(), AFTER_CHAMPIONSHIP_CLOSE);
    await closeDueChallenges(prisma, createLogger(), AFTER_CHAMPIONSHIP_CLOSE);

    const badges = await prisma.consistencyBadge.findMany({ where: { challengeId: challenge.id } });
    const sealsOf = (studentId) =>
      badges
        .filter((badge) => badge.studentId === studentId)
        .map((badge) => [badge.type, badge.detail])
        .sort(([a], [b]) => a.localeCompare(b));
    expect(badges).toHaveLength(4);
    expect(sealsOf(ana.id)).toEqual([
      [BadgeType.CHAMPIONSHIP_100, null],
      [BadgeType.PODIUM, { position: 1 }],
    ]);
    expect(sealsOf(bia.id)).toEqual([
      [BadgeType.BIGGEST_EVOLUTION, { before: 72, after: 88, rise: 16 }],
      [BadgeType.PODIUM, { position: 2 }],
    ]);
    const closed = await prisma.challenge.findUnique({ where: { id: challenge.id } });
    expect(closed.closedAt).not.toBeNull();
  });

  it('GAM-50 gives no seal to a cancelled championship', async () => {
    const { challenge } = await seedClosedChampionship({ cancelledAt: AFTER_CLOSE_1 });

    await closeDueChallenges(prisma, createLogger(), AFTER_CHAMPIONSHIP_CLOSE);

    expect(await prisma.consistencyBadge.count({ where: { challengeId: challenge.id } })).toBe(0);
    expect(await prisma.challengeConsistencyStanding.count({ where: { challengeId: challenge.id } })).toBe(0);
    const stored = await prisma.challenge.findUnique({ where: { id: challenge.id } });
    expect(stored.closedAt).toBeNull();
  });
});
