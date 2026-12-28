import { describe, it, expect } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  reminderText,
  weekResultText,
  championshipResultText,
  congratulationsText,
  messageRoute,
} from '../../src/helpers/consistency-messages.js';
import { ChallengeVisibility } from '../../src/constants/challenge.js';
import {
  BadgeType,
  NotificationKind,
  NotificationRoute,
  Pillar,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';

const { Decimal } = Prisma;

const CHALLENGE_ID = 'c0ffee00-0000-4000-8000-000000000001';
const CLOSED = Object.freeze({ challengeId: CHALLENGE_ID, name: 'Verão 2027', position: 5, average: new Decimal('96.25') });

// Pillar row of the running week as the student overview builds it
function pillar(name, done, expected) {
  return { pillar: name, done, expected, missing: Math.max(expected - done, 0) };
}

describe('reminderText', () => {
  it('GAM-37 lists what is missing', () => {
    const one = reminderText([pillar(Pillar.WORKOUTS, 2, 3), pillar(Pillar.CARDIO, 2, 2)]);
    const many = reminderText([pillar(Pillar.WORKOUTS, 1, 3), pillar(Pillar.CARDIO, 1, 2)]);

    expect(one.title).toBe('Faltam 3h pra fechar a semana.');
    expect(one.body).toBe('Falta 1 treino. Os outros pilares já estão em 100%.');
    expect(many.title).toBe('Faltam 3h pra fechar a semana.');
    expect(many.body).toBe('Faltam 2 treinos e 1 cardio.');
    expect(one.data).toEqual({ kind: NotificationKind.WEEK_REMINDER, route: NotificationRoute.HOME });
  });

  it('GAM-37 has nothing to remind with every pillar done', () => {
    expect(reminderText([pillar(Pillar.WORKOUTS, 3, 3)])).toBeNull();
    expect(reminderText([])).toBeNull();
  });
});

describe('weekResultText', () => {
  it('GAM-38 picks the 100% or the below copy', () => {
    const full = weekResultText({ status: WeekStatus.VALID, score: new Decimal(100) });
    const below = weekResultText({ status: WeekStatus.VALID, score: new Decimal('99.5') });

    expect(full.body).toBe('Semana fechada. 100% do combinado, do teu jeito.');
    expect(below.body).toBe('Semana corrida? Acontece. Segunda começa outra.');
    expect(full.data).toEqual({ kind: NotificationKind.WEEK_RESULT, route: NotificationRoute.WEEK_CLOSED });
  });

  it('GAM-47 handles a week paused after the reminder', () => {
    const paused = weekResultText({ status: WeekStatus.PAUSED, score: null });

    expect(paused.body).toBe('Semana pausada. Ela não conta no ranking e não quebra tua sequência.');
    expect(paused.body).not.toMatch(/\d/);
    expect(weekResultText({ status: WeekStatus.NEUTRAL, score: null })).toBeNull();
  });
});

describe('championshipResultText', () => {
  it('GAM-39 tells the place, the average and E mais N', () => {
    const alone = championshipResultText(CLOSED, { visibility: ChallengeVisibility.FULL, minor: false, othersCount: 0 });
    const withOne = championshipResultText(CLOSED, { visibility: ChallengeVisibility.FULL, minor: false, othersCount: 1 });
    const withTwo = championshipResultText(CLOSED, { visibility: ChallengeVisibility.FULL, minor: false, othersCount: 2 });

    expect(alone.body).toBe('Verão 2027 encerrado: tu terminou em 5º, com 96%.');
    expect(withOne.body).toBe('Verão 2027 encerrado: tu terminou em 5º, com 96%. E mais 1 campeonato encerrado.');
    expect(withTwo.body).toBe('Verão 2027 encerrado: tu terminou em 5º, com 96%. E mais 2 campeonatos encerrados.');
    expect(alone.data).toEqual({
      kind: NotificationKind.CHAMPIONSHIP_RESULT,
      route: `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${CHALLENGE_ID}`,
      challengeId: CHALLENGE_ID,
    });
  });

  it('GAM-54 drops the average with position only and the place with visibility off or a minor', () => {
    const positionOnly = championshipResultText(CLOSED, { visibility: ChallengeVisibility.POSITION, minor: false, othersCount: 0 });
    const off = championshipResultText(CLOSED, { visibility: ChallengeVisibility.OFF, minor: false, othersCount: 0 });
    const minor = championshipResultText(CLOSED, { visibility: ChallengeVisibility.FULL, minor: true, othersCount: 0 });
    const unranked = championshipResultText({ ...CLOSED, position: null, average: null }, { visibility: ChallengeVisibility.FULL, minor: false, othersCount: 0 });

    expect(positionOnly.body).toBe('Verão 2027 encerrado: tu terminou em 5º.');
    expect(off.body).toBe('Verão 2027 encerrado. Tua sequência e teus selos continuam.');
    expect(minor.body).toBe('Verão 2027 encerrado. Tua sequência e teus selos continuam.');
    expect(unranked.body).toBe('Verão 2027 encerrado. Tua sequência e teus selos continuam.');
    expect(`${positionOnly.body}${off.body}${minor.body}`).not.toContain('96');
  });
});

describe('congratulationsText', () => {
  it('GAM-31 names the trainer, the seal and the championship', () => {
    const podium = congratulationsText('Carla', { type: BadgeType.PODIUM, level: null }, CLOSED);
    const streak = congratulationsText('Carla', { type: BadgeType.STREAK, level: 4 }, CLOSED);

    expect(podium.body).toBe('Carla te parabenizou: Pódio no Verão 2027.');
    expect(streak.body).toBe('Carla te parabenizou: Sequência 4 no Verão 2027.');
    expect(podium.data).toEqual({
      kind: NotificationKind.CONGRATS,
      route: `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${CHALLENGE_ID}`,
      challengeId: CHALLENGE_ID,
    });
  });
});

describe('messageRoute', () => {
  it('GAM-43 routes the reminder to Início and the result to its moment', () => {
    expect(messageRoute(NotificationKind.WEEK_REMINDER)).toBe('/home');
    expect(messageRoute(NotificationKind.WEEK_RESULT)).toBe('/ranking/moments/week');
    expect(messageRoute(NotificationKind.CHAMPIONSHIP_RESULT, { challengeId: CHALLENGE_ID })).toBe(
      `/ranking/moments/championship/${CHALLENGE_ID}`,
    );
  });
});
