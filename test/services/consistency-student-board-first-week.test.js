import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStudentBoard } from '../../src/services/consistency-student-board-service.js';
import { materializeTargets } from '../../src/services/consistency-target-service.js';
import { countDone } from '../../src/services/consistency-progress-service.js';
import { ChallengeStatus, ChallengeVisibility } from '../../src/constants/challenge.js';
import { AppearAs, CONSISTENCY_PRIVACY_TERM_VERSION, WeekStripStatus } from '../../src/constants/consistency-ranking.js';
import { countsFrom, createWorld, dateOnly, weeklyResult } from '../helpers/consistency-student-world.js';

vi.mock('../../src/services/consistency-target-service.js', async (importOriginal) => ({ ...(await importOriginal()), materializeTargets: vi.fn() }));
vi.mock('../../src/services/consistency-progress-service.js', async (importOriginal) => ({ ...(await importOriginal()), countDone: vi.fn() }));

const TRAINER = 'trainer-1';
// Wednesday 2026-11-25 12:00 in São Paulo; the running week starts Monday 2026-11-23 00:00 there (03:00 UTC)
const NOW = new Date('2026-11-25T15:00:00.000Z');
const RUNNING_WEEK_START = '2026-11-23';
const RUNNING_WEEK_START_INSTANT = new Date('2026-11-23T03:00:00.000Z');
const JOINED_TODAY = new Date('2026-11-25T13:00:00.000Z');
const JOINED_LAST_SUNDAY = new Date('2026-11-22T20:00:00.000Z');
const OLD_LINK = new Date('2026-01-01T12:00:00.000Z');
const JOINED_BEFORE_START = new Date('2026-10-01T12:00:00.000Z');
const WEIGHTS = { workouts: 30, diet: 30, cardio: 15, feedback: 15, hydration: 10 };
const CAMILA_PARTIAL = 50;

let world;
let s3BucketHandler;

// Weekly championship row as Prisma stores it; endDate is the Sunday of its last week. Verão 2027 runs 6 weeks from 2026-11-09 (now in week 3)
function championship(overrides = {}) {
  const startDate = dateOnly(overrides.start ?? '2026-11-09');
  const weeks = overrides.weeks ?? 6;
  const { start, ...rest } = overrides;
  return {
    id: 'verao',
    trainerId: TRAINER,
    name: 'Verão 2027',
    description: null,
    format: 'weeks',
    startDate,
    endDate: new Date(startDate.getTime() + (weeks * 7 - 1) * 86400000),
    weeks,
    minPodiumWeeks: 2,
    anonymousRanking: false,
    visibility: ChallengeVisibility.FULL,
    ownerType: 'trainer',
    cancelledAt: null,
    closedAt: null,
    closeRequestedAt: null,
    startScheduledAt: null,
    weights: WEIGHTS,
    activePillars: ['workouts', 'cardio'],
    createdAt: JOINED_BEFORE_START,
    ...rest,
    weeks,
  };
}

// Adds a student linked to the trainer long before the championship, shown by name
function addStudent(id, firstName, lastName) {
  world.tables.user.push({ id, firstName, lastName, username: id, avatarUrl: null, birthDate: null, email: `${id}@example.com` });
  world.tables.trainerStudent.push({ id: `ts-${id}`, trainerId: TRAINER, studentId: id, activeOnPlan: true, createdAt: OLD_LINK });
  world.tables.consistencyPrivacyPref.push({
    id: `pp-${id}`, studentId: id, appearAs: AppearAs.NAME, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: OLD_LINK,
  });
}

// Closed weeks of a student keyed by Monday, each with workouts done out of 4 and cardio complete
function closedWeeks(studentId, workoutsByWeek) {
  for (const [week, workoutsDone] of Object.entries(workoutsByWeek)) {
    world.tables.consistencyWeeklyResult.push(weeklyResult(TRAINER, studentId, week, { workouts: [workoutsDone, 4], cardio: [2, 2] }));
  }
}

// Verão 2027 with Ana and Bruno since before the start and Camila entering at the given instant, with 2 of 4 workouts and 1 of 2 cardio this week (50)
function teamWithCamilaJoining(camilaJoinedAt, overrides = {}) {
  addStudent('ana', 'Ana', 'Souza');
  addStudent('bruno', 'Bruno', 'Costa');
  addStudent('camila', 'Camila', 'Rocha');
  closedWeeks('ana', { '2026-11-09': 4, '2026-11-16': 4 });
  closedWeeks('bruno', { '2026-11-09': 2, '2026-11-16': 2 });
  world.targets.set('camila', { workouts: 4, cardio: 2 });
  world.done.set('camila', { workouts: 2, cardio: 1 });
  const row = championship(overrides);
  world.tables.challenge.push(row);
  for (const [studentId, createdAt] of [['ana', JOINED_BEFORE_START], ['bruno', JOINED_BEFORE_START], ['camila', camilaJoinedAt]]) {
    world.tables.challengeParticipant.push({ id: `cp-${row.id}-${studentId}`, challengeId: row.id, studentId, createdAt });
  }
  return row;
}

// Board of Verão 2027 as Camila sees it now
const camilaBoard = () => getStudentBoard(world.prisma, 'camila', 'verao', { s3BucketHandler }, NOW);

// Strip entry of the running week
function runningWeekOf(me) {
  return me.weekStrip.find((week) => week.weekStart === RUNNING_WEEK_START);
}

beforeEach(() => {
  world = createWorld();
  s3BucketHandler = { resolveUrl: vi.fn(async (stored) => stored ?? null) };
  materializeTargets.mockImplementation(countsFrom(world.targets));
  countDone.mockImplementation(countsFrom(world.done));
});

describe('getStudentBoard me.week when the running week does not count for the participant', () => {
  describe('participant who entered the championship after the running week started', () => {
    it('should return me.week null instead of a live partial', async () => {
      teamWithCamilaJoining(JOINED_TODAY);

      const { challenge, me } = await camilaBoard();

      expect(challenge.status).toBe(ChallengeStatus.ACTIVE);
      expect(me.week).toBeNull();
    });

    it('should keep the running week neutral in the strip, matching the null week', async () => {
      teamWithCamilaJoining(JOINED_TODAY);

      const { me } = await camilaBoard();

      expect(runningWeekOf(me)).toEqual({ week: 3, weekStart: RUNNING_WEEK_START, status: WeekStripStatus.NEUTRAL, score: null, jokerUsed: false });
    });

    it('should return me.week null even when the visibility hides the ranking figures', async () => {
      teamWithCamilaJoining(JOINED_TODAY, { visibility: ChallengeVisibility.OFF });

      const { me } = await camilaBoard();

      expect(me.week).toBeNull();
    });

    it('should return me.week null one millisecond after the week start instant', async () => {
      teamWithCamilaJoining(new Date(RUNNING_WEEK_START_INSTANT.getTime() + 1));

      const { me } = await camilaBoard();

      expect(me.week).toBeNull();
      expect(runningWeekOf(me).status).toBe(WeekStripStatus.NEUTRAL);
    });

    it('should return me.week null in the first week of a championship the participant entered mid-week', async () => {
      teamWithCamilaJoining(JOINED_TODAY, { start: RUNNING_WEEK_START, weeks: 4 });

      const { challenge, me } = await camilaBoard();

      expect(challenge).toMatchObject({ status: ChallengeStatus.ACTIVE, currentWeek: 1 });
      expect(me.week).toBeNull();
      expect(me.weekStrip[0]).toMatchObject({ week: 1, status: WeekStripStatus.NEUTRAL, score: null });
    });

    it('should not count the running week in the standings (guard)', async () => {
      teamWithCamilaJoining(JOINED_TODAY);

      const { me, board } = await camilaBoard();

      expect(me).toMatchObject({ position: null, average: null, streak: 0, weeks100: { done: 0, of: 2 } });
      expect(board.items.map((row) => row.displayName)).not.toContain('Camila R.');
    });
  });

  describe('participant whose start a later championship edit moved past the running week start', () => {
    it('should return me.week null when startScheduledAt is after the week start instant', async () => {
      teamWithCamilaJoining(JOINED_BEFORE_START, { startScheduledAt: JOINED_TODAY });

      const { me } = await camilaBoard();

      expect(me.week).toBeNull();
      expect(runningWeekOf(me).status).toBe(WeekStripStatus.NEUTRAL);
    });
  });

  describe('participant for whom the running week counts (unchanged)', () => {
    it('should return the live partial when the entry is exactly the week start instant', async () => {
      teamWithCamilaJoining(RUNNING_WEEK_START_INSTANT);

      const { me } = await camilaBoard();

      expect(me.week).toMatchObject({ score: CAMILA_PARTIAL, paused: false });
      expect(runningWeekOf(me)).toMatchObject({ status: WeekStripStatus.LIVE, score: CAMILA_PARTIAL });
    });

    it('should return the live partial when the entry was before the running week', async () => {
      teamWithCamilaJoining(JOINED_LAST_SUNDAY);

      const { me } = await camilaBoard();

      expect(me.week).toMatchObject({ score: CAMILA_PARTIAL, paused: false });
      expect(runningWeekOf(me)).toMatchObject({ status: WeekStripStatus.LIVE, score: CAMILA_PARTIAL });
    });
  });
});
