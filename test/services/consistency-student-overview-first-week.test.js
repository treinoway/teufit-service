import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getStudentOverview } from '../../src/services/consistency-student-overview-service.js';
import { materializeTargets } from '../../src/services/consistency-target-service.js';
import { countDone } from '../../src/services/consistency-progress-service.js';
import { ChallengeVisibility } from '../../src/constants/challenge.js';
import { StudentOverviewState } from '../../src/constants/consistency-ranking.js';
import { countsFrom, createWorld, dateOnly } from '../helpers/consistency-student-world.js';

vi.mock('../../src/services/consistency-target-service.js', async (importOriginal) => ({ ...(await importOriginal()), materializeTargets: vi.fn() }));
vi.mock('../../src/services/consistency-progress-service.js', async (importOriginal) => ({ ...(await importOriginal()), countDone: vi.fn() }));

const TRAINER = 'trainer-1';
// Wednesday 2026-11-25 12:00 in São Paulo; the running week starts Monday 2026-11-23 00:00 there (03:00 UTC)
const NOW = new Date('2026-11-25T15:00:00.000Z');
const RUNNING_WEEK_START_INSTANT = new Date('2026-11-23T03:00:00.000Z');
const JOINED_TODAY = new Date('2026-11-25T13:00:00.000Z');
const JOINED_BEFORE_START = new Date('2026-11-01T12:00:00.000Z');
const OLD_LINK = new Date('2026-01-01T12:00:00.000Z');
const WEIGHTS = { workouts: 10, diet: 20, cardio: 40, feedback: 20, hydration: 10 };
// 3 of 4 workouts (weight 10) and 0 of 2 cardio (weight 40): 15
const CAMILA_PARTIAL = 15;

let world;

// Weekly championship row as Prisma stores it; endDate is the Sunday of its last week
function championship(id, name, startWeek, weeks, overrides = {}) {
  const startDate = dateOnly(startWeek);
  return {
    id,
    trainerId: TRAINER,
    name,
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
    ...overrides,
  };
}

// Adds Camila linked to the trainer long before any championship, with 3 of 4 workouts and 0 of 2 cardio this week
function addCamila() {
  world.tables.user.push({ id: 'camila', firstName: 'Camila', lastName: 'Rocha', username: 'camila', avatarUrl: null, birthDate: null, email: 'camila@example.com' });
  world.tables.trainerStudent.push({ id: 'ts-camila', trainerId: TRAINER, studentId: 'camila', activeOnPlan: true, createdAt: OLD_LINK });
  world.targets.set('camila', { workouts: 4, cardio: 2 });
  world.done.set('camila', { workouts: 3, cardio: 0 });
}

// Adds a championship with Camila entering it at the given instant
function addChampionshipWithCamila(row, joinedAt) {
  world.tables.challenge.push(row);
  world.tables.challengeParticipant.push({ id: `cp-${row.id}-camila`, challengeId: row.id, studentId: 'camila', createdAt: joinedAt });
  return row;
}

// Verão 2027 (6 weeks from 2026-11-09, now in week 3) with Camila entering at the given instant
function veraoWithCamila(joinedAt, overrides = {}) {
  addCamila();
  return addChampionshipWithCamila(championship('verao', 'Verão 2027', '2026-11-09', 6, overrides), joinedAt);
}

// Overview of Camila now
const camilaOverview = () => getStudentOverview(world.prisma, 'camila', NOW);

beforeEach(() => {
  world = createWorld();
  materializeTargets.mockImplementation(countsFrom(world.targets));
  countDone.mockImplementation(countsFrom(world.done));
});

describe('getStudentOverview week when the running week does not count in the highlighted championship', () => {
  describe('student who entered the highlighted championship after the running week started', () => {
    it('should return week null while keeping the highlight', async () => {
      veraoWithCamila(JOINED_TODAY);

      const overview = await camilaOverview();

      expect(overview.state).toBe(StudentOverviewState.OK);
      expect(overview.highlight).toMatchObject({ challengeId: 'verao' });
      expect(overview.week).toBeNull();
    });

    it('should return week null one millisecond after the week start instant', async () => {
      veraoWithCamila(new Date(RUNNING_WEEK_START_INSTANT.getTime() + 1));

      const overview = await camilaOverview();

      expect(overview.week).toBeNull();
    });

    it('should return week null in the first week of a championship entered mid-week', async () => {
      addCamila();
      addChampionshipWithCamila(championship('verao', 'Verão 2027', '2026-11-23', 4), JOINED_TODAY);

      const overview = await camilaOverview();

      expect(overview.highlight).toMatchObject({ challengeId: 'verao' });
      expect(overview.week).toBeNull();
    });

    it('should return week null even when the visibility hides the figures', async () => {
      veraoWithCamila(JOINED_TODAY, { visibility: ChallengeVisibility.OFF });

      const overview = await camilaOverview();

      expect(overview.week).toBeNull();
    });

    it('should return week null when the highlighted championship does not count it even if another running one does', async () => {
      veraoWithCamila(JOINED_TODAY);
      addChampionshipWithCamila(championship('turma', 'Turma da manhã', '2026-11-16', 6), JOINED_BEFORE_START);

      const overview = await camilaOverview();

      expect(overview.highlight).toMatchObject({ challengeId: 'verao' });
      expect(overview.othersCount).toBe(1);
      expect(overview.week).toBeNull();
    });
  });

  describe('student whose start a later championship edit moved past the running week start', () => {
    it('should return week null when startScheduledAt is after the week start instant', async () => {
      veraoWithCamila(JOINED_BEFORE_START, { startScheduledAt: JOINED_TODAY });

      const overview = await camilaOverview();

      expect(overview.week).toBeNull();
    });
  });

  describe('student for whom the running week counts (unchanged)', () => {
    it('should return the live week when the entry is exactly the week start instant', async () => {
      veraoWithCamila(RUNNING_WEEK_START_INSTANT);

      const overview = await camilaOverview();

      expect(overview.week).toMatchObject({ score: CAMILA_PARTIAL, paused: false });
    });

    it('should return the live week when the entry was before the championship start', async () => {
      veraoWithCamila(JOINED_BEFORE_START);

      const overview = await camilaOverview();

      expect(overview.week).toMatchObject({ score: CAMILA_PARTIAL, paused: false });
    });

    it('should return the general-ranking week when there is no running championship', async () => {
      addCamila();

      const overview = await camilaOverview();

      expect(overview.highlight).toBeNull();
      expect(overview.week).not.toBeNull();
    });
  });
});
