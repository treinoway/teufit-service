/**
 * Texts of the consistency ranking push notifications and the app route each one opens (GAM-31, GAM-37 to GAM-39, GAM-43, GAM-47, GAM-54).
 */

import { ChallengeVisibility } from '../constants/challenge.js';
import {
  BadgeType,
  NotificationKind,
  NotificationRoute,
  PILLAR_MISSING_NOUNS,
  REMINDER_HOURS_BEFORE_CLOSE,
  WeekStatus,
} from '../constants/consistency-ranking.js';
import { effectiveVisibility } from './consistency-anonymize.js';

const FULL_SCORE = 100;
const WEEK_RESULT_TITLE = 'Resultado da semana';
const CHAMPIONSHIP_RESULT_TITLE = 'Campeonato encerrado';
const CONGRATS_TITLE = 'Parabéns!';

const SEAL_LABELS = Object.freeze({
  [BadgeType.CHAMPIONSHIP_100]: 'Campeonato 100%',
  [BadgeType.PODIUM]: 'Pódio',
  [BadgeType.BIGGEST_EVOLUTION]: 'Maior evolução',
  [BadgeType.STREAK]: 'Sequência',
  [BadgeType.MILESTONE]: 'Marco',
});

/**
 * App route a notification opens when tapped: Início for the reminder, the closed week for the result, the championship end for its message (GAM-43, AD-076).
 *
 * @param {string} kind - one of NotificationKind
 * @param {{ challengeId?: string }} [target]
 * @returns {string}
 */
export function messageRoute(kind, { challengeId } = {}) {
  if (kind === NotificationKind.WEEK_REMINDER) return NotificationRoute.HOME;
  if (kind === NotificationKind.WEEK_RESULT) return NotificationRoute.WEEK_CLOSED;
  return `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${challengeId}`;
}

// FCM data payload (string values only) of a notification
function dataOf(kind, challengeId) {
  const data = { kind, route: messageRoute(kind, { challengeId }) };
  return challengeId ? { ...data, challengeId } : data;
}

// "1 treino" or "2 treinos"
function countText(pillar, count) {
  const [singular, plural] = PILLAR_MISSING_NOUNS[pillar];
  return `${count} ${count === 1 ? singular : plural}`;
}

// "A", "A e B" or "A, B e C"
function joinList(items) {
  return items.length === 1 ? items[0] : `${items.slice(0, -1).join(', ')} e ${items[items.length - 1]}`;
}

/**
 * Sunday reminder with what is missing in the week, e.g. "Faltam 3h pra fechar a semana." / "Falta 1 treino.", or null when nothing is missing (GAM-37).
 *
 * @param {{ pillar: string, missing: number }[]} pillars - pillar rows of the running week with a target
 * @returns {{ title: string, body: string, data: object }|null}
 */
export function reminderText(pillars) {
  const missing = pillars.filter((row) => row.missing > 0);
  if (missing.length === 0) return null;
  const verb = missing.length === 1 && missing[0].missing === 1 ? 'Falta' : 'Faltam';
  const othersDone = missing.length < pillars.length ? ' Os outros pilares já estão em 100%.' : '';
  return {
    title: `Faltam ${REMINDER_HOURS_BEFORE_CLOSE}h pra fechar a semana.`,
    body: `${verb} ${joinList(missing.map((row) => countText(row.pillar, row.missing)))}.${othersDone}`,
    data: dataOf(NotificationKind.WEEK_REMINDER),
  };
}

// Sentence of a closed week: 100%, below 100% or paused; null for a neutral week, which gets no message
function weekSentence({ status, score }) {
  if (status === WeekStatus.PAUSED) return 'Semana pausada. Ela não conta no ranking e não quebra tua sequência.';
  if (status !== WeekStatus.VALID || score === null || score === undefined) return null;
  return Number(score) >= FULL_SCORE
    ? 'Semana fechada. 100% do combinado, do teu jeito.'
    : 'Semana corrida? Acontece. Segunda começa outra.';
}

/**
 * Monday result of the closed week; a paused week gets no number and a neutral week no message (GAM-38, GAM-47).
 *
 * @param {{ status: string, score: number|object|null }} result - stored weekly result of the student
 * @returns {{ title: string, body: string, data: object }|null}
 */
export function weekResultText(result) {
  const body = weekSentence(result);
  return body ? { title: WEEK_RESULT_TITLE, body, data: dataOf(NotificationKind.WEEK_RESULT) } : null;
}

// " E mais 1 campeonato encerrado." / " E mais N campeonatos encerrados.", or nothing
function othersSuffix(othersCount) {
  if (!othersCount) return '';
  return othersCount === 1 ? ' E mais 1 campeonato encerrado.' : ` E mais ${othersCount} campeonatos encerrados.`;
}

// Sentence of a closed championship as the student's visibility allows it (GAM-39, GAM-54)
function championshipSentence({ name, position, average }, visibility) {
  if (visibility === ChallengeVisibility.OFF || position === null || position === undefined) {
    return `${name} encerrado. Tua sequência e teus selos continuam.`;
  }
  if (visibility === ChallengeVisibility.POSITION || average === null || average === undefined) {
    return `${name} encerrado: tu terminou em ${position}º.`;
  }
  return `${name} encerrado: tu terminou em ${position}º, com ${Math.round(Number(average))}%.`;
}

/**
 * Championship end message sent instead of the week result: place and average with "Ranking completo ao vivo", place only with "Só a posição", neither with "Desligado" or a minor (GAM-39, GAM-54).
 *
 * @param {{ challengeId: string, name: string, position: number|null, average: number|object|null }} closed
 * @param {{ visibility: string, minor: boolean, othersCount: number }} options - othersCount: other championships of the student closed the same week
 * @returns {{ title: string, body: string, data: object }}
 */
export function championshipResultText(closed, { visibility, minor, othersCount }) {
  const body = `${championshipSentence(closed, effectiveVisibility(visibility, minor))}${othersSuffix(othersCount)}`;
  return { title: CHAMPIONSHIP_RESULT_TITLE, body, data: dataOf(NotificationKind.CHAMPIONSHIP_RESULT, closed.challengeId) };
}

// "Pódio", "Sequência 4", "Marco 10"
function sealLabel({ type, level }) {
  const label = SEAL_LABELS[type];
  return level && (type === BadgeType.STREAK || type === BadgeType.MILESTONE) ? `${label} ${level}` : label;
}

/**
 * Trainer's congratulation push: "<Treinador> te parabenizou: <selo> no <campeonato>." (GAM-31, AD-022).
 *
 * @param {string} trainerName
 * @param {{ type: string, level: number|null }} seal
 * @param {{ challengeId: string, name: string }} championship
 * @returns {{ title: string, body: string, data: object }}
 */
export function congratulationsText(trainerName, seal, championship) {
  return {
    title: CONGRATS_TITLE,
    body: `${trainerName} te parabenizou: ${sealLabel(seal)} no ${championship.name}.`,
    data: dataOf(NotificationKind.CONGRATS, championship.challengeId),
  };
}
