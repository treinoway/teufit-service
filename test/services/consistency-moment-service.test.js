import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ackMoment, getPendingMoments } from '../../src/services/consistency-moment-service.js';
import { materializeTargets } from '../../src/services/consistency-target-service.js';
import { countDone } from '../../src/services/consistency-progress-service.js';
import { ChallengeVisibility } from '../../src/constants/challenge.js';
import {
  ANONYMOUS_DISPLAY_NAME,
  AppearAs,
  BadgeType,
  CONSISTENCY_PRIVACY_TERM_VERSION,
  ConsistencyErrorCode,
  ConsistencyMessageCode,
  Faixa,
  MomentKind,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';
import { countsFrom, createWorld, dateOnly, weeklyResult } from '../helpers/consistency-student-world.js';

vi.mock('../../src/services/consistency-target-service.js', async (importOriginal) => ({ ...(await importOriginal()), materializeTargets: vi.fn() }));
vi.mock('../../src/services/consistency-progress-service.js', async (importOriginal) => ({ ...(await importOriginal()), countDone: vi.fn() }));

const TRAINER = 'trainer-1';
// Monday 2026-11-30 12:00 in São Paulo: the week of 2026-11-23 closed on Sunday 29 at 21:00 (trainer default)
const NOW = new Date('2026-11-30T15:00:00.000Z');
const LAST_WEEK = '2026-11-23';
const WEEK_CLOSED_AT = new Date('2026-11-30T00:00:00.000Z');
const CHAMPIONSHIP_CLOSED_AT = new Date('2026-11-30T00:15:00.000Z');
const OLD_LINK = new Date('2026-01-01T12:00:00.000Z');
const JOINED = new Date('2026-10-01T12:00:00.000Z');
const WEIGHTS = { workouts: 30, diet: 30, cardio: 15, feedback: 15, hydration: 10 };
const WEEK_KEY = `${MomentKind.WEEK_CLOSED}:${TRAINER}:${LAST_WEEK}`;

let world;

// Adds a student linked to the trainer who chose to appear by name unless told otherwise
function addStudent(id, firstName, lastName, { birthDate = null, appearAs = AppearAs.NAME } = {}) {
  world.tables.user.push({ id, firstName, lastName, username: id, avatarUrl: null, birthDate, email: `${id}@example.com` });
  world.tables.trainerStudent.push({ id: `ts-${id}`, trainerId: TRAINER, studentId: id, activeOnPlan: true, createdAt: OLD_LINK });
  if (appearAs !== AppearAs.PENDING) {
    world.tables.consistencyPrivacyPref.push({ id: `pp-${id}`, studentId: id, appearAs, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: OLD_LINK });
  }
}

// Closed weeks of a student keyed by Monday: workouts done out of 4 (cardio complete) and whether the joker saved it
function closedWeeks(studentId, weeks) {
  for (const [week, workoutsDone, jokerUsed = false] of weeks) {
    world.tables.consistencyWeeklyResult.push({
      ...weeklyResult(TRAINER, studentId, week, { workouts: [workoutsDone, 4], cardio: [2, 2] }),
      streakThreshold: 100,
      jokerUsed,
    });
  }
}

// Closed-week mark of the trainer's last week
function markLastWeekClosed() {
  world.tables.consistencyWeekClose.push({ id: 'wc-1', trainerId: TRAINER, weekStart: dateOnly(LAST_WEEK), closedAt: WEEK_CLOSED_AT, studentsCount: 1 });
}

// Weekly championship row; endDate is the Sunday of its last week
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
    createdAt: JOINED,
    ...overrides,
  };
}

// Adds a championship with its participants
function addChampionship(row, studentIds) {
  world.tables.challenge.push(row);
  for (const studentId of studentIds) {
    world.tables.challengeParticipant.push({ id: `cp-${row.id}-${studentId}`, challengeId: row.id, studentId, createdAt: JOINED });
  }
  return row;
}

// Championship of 4 weeks from 2026-11-02 that closed with the week of 2026-11-23
function closedChampionship(id, name, studentIds, overrides = {}) {
  return addChampionship(championship(id, name, '2026-11-02', 4, { closedAt: CHAMPIONSHIP_CLOSED_AT, ...overrides }), studentIds);
}

// Frozen standing of a student in a championship
function freeze(challengeId, studentId, position, average, weeks100 = 0) {
  world.tables.challengeConsistencyStanding.push({
    id: `cs-${challengeId}-${studentId}`, challengeId, studentId, position, eligible: position !== null, average, validWeeks: 4, weeks100, streak: 0, frozenAt: CHAMPIONSHIP_CLOSED_AT,
  });
}

// Seal of a student as the closes store it
function addSeal(studentId, type, { level = null, challengeId = null, weekStart = null, detail = null } = {}) {
  world.tables.consistencyBadge.push({
    id: `b-${studentId}-${type}-${level ?? '-'}-${challengeId ?? '-'}`,
    studentId, challengeId, type, level, weekStart: weekStart ? dateOnly(weekStart) : null, detail,
    uniqueKey: `${type}:${level ?? '-'}:${challengeId ?? '-'}`, earnedAt: CHAMPIONSHIP_CLOSED_AT, congratulatedAt: null,
  });
}

// Camila (2nd, 95) between Ana (1st, 100) and Bruno (3rd, 80) in Sprint; Camila won Pódio and Sequência 4, Bruno Maior evolução
function closedSprint(overrides = {}, { anaAppearAs = AppearAs.NAME, brunoBirthDate = null } = {}) {
  addStudent('camila', 'Camila', 'Rocha');
  addStudent('ana', 'Ana', 'Souza', { appearAs: anaAppearAs });
  addStudent('bruno', 'Bruno', 'Costa', { birthDate: brunoBirthDate });
  closedWeeks('camila', [['2026-11-02', 4], ['2026-11-09', 4], ['2026-11-16', 4], [LAST_WEEK, 4]]);
  markLastWeekClosed();
  const sprint = closedChampionship('sprint', 'Sprint', ['camila', 'ana', 'bruno'], overrides);
  freeze('sprint', 'ana', 1, 100, 4);
  freeze('sprint', 'camila', 2, 95, 3);
  freeze('sprint', 'bruno', 3, 80, 0);
  addSeal('camila', BadgeType.PODIUM, { challengeId: 'sprint', detail: { position: 2 } });
  addSeal('camila', BadgeType.STREAK, { level: 4, weekStart: LAST_WEEK });
  addSeal('ana', BadgeType.PODIUM, { challengeId: 'sprint', detail: { position: 1 } });
  addSeal('bruno', BadgeType.BIGGEST_EVOLUTION, { challengeId: 'sprint', detail: { before: 60, after: 80, rise: 20 } });
  return sprint;
}

// Pending moments of Camila now
const camilaMoments = () => getPendingMoments(world.prisma, 'camila', NOW);

// The only championship moment of a list
function championshipMomentOf(moments) {
  const found = moments.filter((moment) => moment.kind === MomentKind.CHAMPIONSHIP_CLOSED);
  expect(found).toHaveLength(1);
  return found[0];
}

beforeEach(() => {
  world = createWorld();
  materializeTargets.mockImplementation(countsFrom(world.targets));
  countDone.mockImplementation(countsFrom(world.done));
});

describe('getPendingMoments', () => {
  it('GAM-15 returns the last closed week once until acknowledged', async () => {
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [['2026-11-16', 4], [LAST_WEEK, 4]]);
    markLastWeekClosed();
    world.targets.set('camila', { workouts: 4, cardio: 2 });

    const first = await camilaMoments();

    expect(first).toEqual([{
      kind: MomentKind.WEEK_CLOSED,
      key: WEEK_KEY,
      weekStart: LAST_WEEK,
      weekNumber: null,
      closedAt: WEEK_CLOSED_AT,
      status: WeekStatus.VALID,
      score: 100,
      pillars: [
        { pillar: 'workouts', done: 4, expected: 4, missing: 0, complete: true },
        { pillar: 'cardio', done: 2, expected: 2, missing: 0, complete: true },
      ],
      jokerUsed: false,
      streak: 2,
      nextTarget: { workouts: 4, cardio: 2 },
      highlight: null,
      shareEnabled: true,
    }]);

    await ackMoment(world.prisma, 'camila', WEEK_KEY, NOW);
    await ackMoment(world.prisma, 'camila', WEEK_KEY, NOW);
    expect(await camilaMoments()).toEqual([]);
    expect(world.tables.consistencyMomentAck).toHaveLength(1);
    await expect(ackMoment(world.prisma, 'camila', 'whatever:1', NOW)).rejects.toMatchObject({
      httpStatus: 400,
      error: ConsistencyErrorCode.MOMENT_INVALID,
      messageCode: ConsistencyMessageCode.MOMENT_INVALID,
    });
  });

  it('GAM-16 flags the joker that held the streak', async () => {
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [['2026-11-09', 4], ['2026-11-16', 4], [LAST_WEEK, 2, true]]);
    markLastWeekClosed();

    const [moment] = await camilaMoments();

    expect(moment).toMatchObject({ kind: MomentKind.WEEK_CLOSED, score: 66.6667, jokerUsed: true, streak: 2 });
  });

  it('GAM-17 returns the highlighted championship before and after only when its average is visible', async () => {
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [['2026-11-16', 4], [LAST_WEEK, 2]]);
    markLastWeekClosed();

    const [alone] = await camilaMoments();
    const verao = addChampionship(championship('verao', 'Verão 2027', '2026-11-16', 6), ['camila']);
    const [full] = await camilaMoments();
    verao.visibility = ChallengeVisibility.POSITION;
    const [positionOnly] = await camilaMoments();

    expect(alone.highlight).toBeNull();
    expect(full.highlight).toEqual({ challengeId: 'verao', name: 'Verão 2027', visibility: ChallengeVisibility.FULL, before: 100, after: 83.3334 });
    expect(full.weekNumber).toBe(2);
    expect(positionOnly.highlight).toEqual({ challengeId: 'verao', name: 'Verão 2027', visibility: ChallengeVisibility.POSITION, before: null, after: null });
  });

  it('GAM-18 replaces the week with each closed championship in name order', async () => {
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [['2026-11-16', 4], [LAST_WEEK, 4]]);
    markLastWeekClosed();
    closedChampionship('sprint', 'Sprint', ['camila']);
    closedChampionship('arrancada', 'Arrancada', ['camila']);
    freeze('sprint', 'camila', 1, 100, 4);
    freeze('arrancada', 'camila', 1, 100, 4);

    const moments = await camilaMoments();
    for (const moment of moments) await ackMoment(world.prisma, 'camila', moment.key, NOW);
    const afterAck = await camilaMoments();

    expect(moments.map((moment) => [moment.kind, moment.key, moment.name])).toEqual([
      [MomentKind.CHAMPIONSHIP_CLOSED, `${MomentKind.CHAMPIONSHIP_CLOSED}:arrancada`, 'Arrancada'],
      [MomentKind.CHAMPIONSHIP_CLOSED, `${MomentKind.CHAMPIONSHIP_CLOSED}:sprint`, 'Sprint'],
    ]);
    expect(afterAck).toEqual([]);
  });

  it('GAM-19 returns position, average, band, seals, podium and biggest evolution with full visibility', async () => {
    closedSprint();

    const moment = championshipMomentOf(await camilaMoments());

    expect(moment).toEqual({
      kind: MomentKind.CHAMPIONSHIP_CLOSED,
      key: `${MomentKind.CHAMPIONSHIP_CLOSED}:sprint`,
      challengeId: 'sprint',
      name: 'Sprint',
      period: { startDate: '2026-11-02', endDate: '2026-11-29' },
      visibility: ChallengeVisibility.FULL,
      position: 2,
      faixa: Faixa.CONSTANT,
      average: 95,
      weeks100: 3,
      weeksTotal: 4,
      streak: 4,
      jokersUsed: 0,
      newSeal: { type: BadgeType.PODIUM, level: null },
      nextBadge: { type: BadgeType.STREAK, level: 12, current: 4, target: 12 },
      podium: [
        { displayName: 'Ana S.', position: 1, average: 100, isMe: false },
        { displayName: 'Camila R.', position: 2, average: 95, isMe: true },
        { displayName: 'Bruno C.', position: 3, average: 80, isMe: false },
      ],
      club100: 1,
      biggestEvolution: { displayName: 'Bruno C.', before: 60, after: 80 },
      shareEnabled: true,
    });
  });

  it('GAM-23 disables sharing when seals are off', async () => {
    const sealsOff = { id: 'cfg-1', trainerId: TRAINER, badgesEnabled: false };
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [[LAST_WEEK, 4]]);
    markLastWeekClosed();
    world.tables.consistencyRankingConfig.push(sealsOff);
    const [week] = await camilaMoments();

    world = createWorld();
    closedSprint();
    world.tables.consistencyRankingConfig.push(sealsOff);
    const championshipMoment = championshipMomentOf(await camilaMoments());

    expect(week).toMatchObject({ kind: MomentKind.WEEK_CLOSED, shareEnabled: false });
    expect(championshipMoment).toMatchObject({ shareEnabled: false, newSeal: null, nextBadge: null });
  });

  it('GAM-49 gives a minor no peer names', async () => {
    closedSprint();
    world.tables.user.find((user) => user.id === 'camila').birthDate = dateOnly('2010-05-01');

    const moment = championshipMomentOf(await camilaMoments());

    expect(moment.podium).toBeNull();
    expect(moment.biggestEvolution).toBeNull();
    expect(JSON.stringify(moment)).not.toMatch(/Ana|Bruno/);
  });

  it('GAM-50 skips a cancelled championship', async () => {
    addStudent('camila', 'Camila', 'Rocha');
    closedWeeks('camila', [[LAST_WEEK, 4]]);
    markLastWeekClosed();
    addChampionship(championship('cancelado', 'Cancelado', '2026-11-02', 4, { cancelledAt: new Date('2026-11-20T12:00:00.000Z') }), ['camila']);

    const moments = await camilaMoments();

    expect(moments.map((moment) => moment.kind)).toEqual([MomentKind.WEEK_CLOSED]);
  });

  it('GAM-52 hides position, band, average, podium, evolution and the Pódio seal with visibility off or a minor', async () => {
    const sprint = closedSprint({ visibility: ChallengeVisibility.OFF });

    const off = championshipMomentOf(await camilaMoments());
    sprint.visibility = ChallengeVisibility.FULL;
    world.tables.user.find((user) => user.id === 'camila').birthDate = dateOnly('2010-05-01');
    const minor = championshipMomentOf(await camilaMoments());

    for (const moment of [off, minor]) {
      expect(moment).toMatchObject({
        visibility: ChallengeVisibility.OFF,
        position: null,
        faixa: null,
        average: null,
        podium: null,
        club100: null,
        biggestEvolution: null,
        weeks100: 3,
        streak: 4,
        newSeal: { type: BadgeType.STREAK, level: 4 },
        nextBadge: { type: BadgeType.STREAK, level: 12, current: 4, target: 12 },
      });
    }
  });

  it('GAM-53 returns only position and band with position only', async () => {
    closedSprint({ visibility: ChallengeVisibility.POSITION });

    const moment = championshipMomentOf(await camilaMoments());

    expect(moment).toMatchObject({
      visibility: ChallengeVisibility.POSITION,
      position: 2,
      faixa: Faixa.CONSTANT,
      average: null,
      podium: null,
      club100: null,
      biggestEvolution: null,
    });
  });

  it('GAM-55 shows peers as Aluno do time by consent, anonymous ranking or age', async () => {
    const sprint = closedSprint({}, { anaAppearAs: AppearAs.PENDING, brunoBirthDate: dateOnly('2010-05-01') });

    const byRules = championshipMomentOf(await camilaMoments());
    sprint.anonymousRanking = true;
    world.tables.user.find((user) => user.id === 'bruno').birthDate = null;
    world.tables.consistencyPrivacyPref.push({ id: 'pp-ana-2', studentId: 'ana', appearAs: AppearAs.NAME, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: OLD_LINK });
    const anonymous = championshipMomentOf(await camilaMoments());

    expect(byRules.podium.map((row) => row.displayName)).toEqual([ANONYMOUS_DISPLAY_NAME, 'Camila R.', ANONYMOUS_DISPLAY_NAME]);
    expect(byRules.biggestEvolution.displayName).toBe(ANONYMOUS_DISPLAY_NAME);
    expect(anonymous.podium.map((row) => row.displayName)).toEqual([ANONYMOUS_DISPLAY_NAME, 'Camila R.', ANONYMOUS_DISPLAY_NAME]);
    expect(anonymous.biggestEvolution.displayName).toBe(ANONYMOUS_DISPLAY_NAME);
  });

  it('GAM-55 shows peers who chose to appear anonymous as Aluno do time', async () => {
    closedSprint({}, { anaAppearAs: AppearAs.ANONYMOUS });
    world.tables.consistencyPrivacyPref.find((pref) => pref.studentId === 'bruno').appearAs = AppearAs.ANONYMOUS;

    const moment = championshipMomentOf(await camilaMoments());

    expect(moment.podium.map((row) => row.displayName)).toEqual([ANONYMOUS_DISPLAY_NAME, 'Camila R.', ANONYMOUS_DISPLAY_NAME]);
    expect(moment.biggestEvolution.displayName).toBe(ANONYMOUS_DISPLAY_NAME);
  });

  it('GAM-56 disables sharing when the average is hidden', async () => {
    const sprint = closedSprint();

    const full = championshipMomentOf(await camilaMoments());
    sprint.visibility = ChallengeVisibility.POSITION;
    const positionOnly = championshipMomentOf(await camilaMoments());
    sprint.visibility = ChallengeVisibility.OFF;
    const off = championshipMomentOf(await camilaMoments());

    expect([full.shareEnabled, positionOnly.shareEnabled, off.shareEnabled]).toEqual([true, false, false]);
  });
});
