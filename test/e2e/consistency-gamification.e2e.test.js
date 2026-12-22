import 'dotenv/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { prisma } from '../../src/db.js';
import { closeDueWeeks } from '../../src/services/consistency-close-service.js';
import { historyOf } from '../../src/services/consistency-student-history-service.js';
import { jokerState, streakOf } from '../../src/helpers/consistency-streak.js';
import { BadgeType, Pillar, StreakThreshold, WeekStatus } from '../../src/constants/consistency-ranking.js';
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

// Logger double
function createLogger() {
  return { info: vi.fn(), error: vi.fn() };
}

e2eDescribe('consistency gamification', () => {
  beforeEach(async () => {
    await cleanDatabase();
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
});
