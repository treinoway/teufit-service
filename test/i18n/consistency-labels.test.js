import { describe, it, expect } from 'vitest';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { LANGUAGE_HEADER } from '../../src/i18n/constants.js';
import { languageOnRequestHook, applyLabelsPreSerializationHook } from '../../api/hooks/i18n-hook.js';
import { getMyChallengeConsistencySchema, getMyConsistencyOverviewSchema } from '../../api/schemas/my-consistency-ranking-route.schema.js';
import { listMyChallengesSchema } from '../../api/schemas/challenge-route.schema.js';
import { ChallengeFormat, ChallengeStatus, ChallengeVisibility } from '../../src/constants/challenge.js';
import {
  AppearAs,
  CONSISTENCY_PRIVACY_TERM_VERSION,
  Faixa,
  Pillar,
  StudentOverviewState,
  WeekStatus,
  WeekStripStatus,
} from '../../src/constants/consistency-ranking.js';

const PILLAR_NAMESPACE = 'consistencyPillar';
const WEEK_STATUS_NAMESPACE = 'consistencyWeekStatus';
const WEEK_STRIP_STATUS_NAMESPACE = 'consistencyWeekStripStatus';

const NAMESPACE_ENUMS = [
  [PILLAR_NAMESPACE, Pillar],
  [WEEK_STATUS_NAMESPACE, WeekStatus],
  [WEEK_STRIP_STATUS_NAMESPACE, WeekStripStatus],
];

const PT_BR = 'pt-BR';
const EN_US = 'en-US';

const LOCALES = [
  [PT_BR, ptBR],
  [EN_US, enUS],
];

const HTTP_OK = 200;
const BOARD_SCHEMA = getMyChallengeConsistencySchema.response[HTTP_OK];
const LIST_SCHEMA = listMyChallengesSchema.response[HTTP_OK];
const OVERVIEW_SCHEMA = getMyConsistencyOverviewSchema.response[HTTP_OK];
const FAIXA_LABEL_KEY = 'faixaLabel';

// Runs the two i18n hooks of the server over a payload, as a 200 answer of a route with this response schema
function respond(responseSchema, payload, headers = {}) {
  const request = { headers, routeOptions: { schema: { response: { [HTTP_OK]: responseSchema } } } };
  languageOnRequestHook(request, {}, () => {});
  let sent;
  applyLabelsPreSerializationHook(request, { statusCode: HTTP_OK }, payload, (_error, result) => {
    sent = result;
  });
  return sent;
}

// Header a client sends to choose the language
function languageHeader(language) {
  return { [LANGUAGE_HEADER]: language };
}

// Label a locale file holds for an enum value of a categorical namespace
function labelIn(locale, namespace, value) {
  return locale.categorical[namespace]?.[value];
}

// A participant as the board returns them to another participant
function peerRow(position, faixa) {
  return {
    key: `row-${position}`,
    displayName: 'Aluno do time',
    initials: '',
    avatarUrl: null,
    position,
    average: 80,
    faixa,
    streak: 1,
    isMe: false,
  };
}

// The student's own figures in a running championship with visibility full
function meBlock() {
  return {
    appearsAs: 'Camila R.',
    position: 3,
    total: 5,
    faixa: Faixa.STEADY,
    average: 80,
    weeks100: { done: 0, of: 2 },
    streak: 2,
    entering: null,
    firstPlaceShared: null,
    week: {
      score: 50,
      status: WeekStatus.VALID,
      paused: false,
      closesAt: '2026-12-13T21:00:00.000Z',
      pillars: Object.values(Pillar).map((pillar) => ({ pillar, done: 1, expected: 3, missing: 2, complete: false })),
      missingPhrase: 'Faltam 2 treinos.',
    },
    weekStrip: Object.values(WeekStripStatus).map((status, index) => ({
      week: index + 1,
      weekStart: '2026-11-02',
      status,
      score: null,
    })),
    effectiveWeights: Object.values(Pillar).map((pillar) => ({ pillar, weight: 20, percent: 20 })),
  };
}

// Classification with every peer list filled, one row per faixa spread over them
function boardBlock() {
  return {
    podium: [{ ...peerRow(1, Faixa.FULL), shared: false }, { ...peerRow(2, Faixa.CONSTANT), shared: false }],
    club100: { total: 1, members: [peerRow(1, Faixa.FULL)] },
    tieSentence: null,
    neighbors: [peerRow(2, Faixa.CONSTANT), peerRow(3, Faixa.STEADY), peerRow(4, Faixa.RESTARTING)],
    entering: [{ ...peerRow(null, Faixa.ENTERING), validWeeks: 1, required: 2, weeksMissing: 1 }],
    total: 4,
    page: 1,
    pageSize: 20,
    totalPages: 1,
    items: [peerRow(1, Faixa.FULL), peerRow(2, Faixa.CONSTANT), peerRow(3, Faixa.STEADY), peerRow(4, Faixa.RESTARTING)],
  };
}

// Body of GET /my/challenges/:id/consistency as the service returns it, before the labels
function boardPayload(overrides = {}) {
  return {
    challenge: {
      id: '0b0f6a52-6f0e-4c58-9d0e-2f1f5a7b9c01',
      name: 'Verão 2027',
      description: null,
      status: ChallengeStatus.ACTIVE,
      startDate: '2026-11-23',
      endDate: '2026-12-20',
      weeks: 4,
      currentWeek: 3,
      participantCount: 6,
      closedAt: null,
    },
    visibility: ChallengeVisibility.FULL,
    closesAt: '2026-12-13T21:00:00.000Z',
    me: meBlock(),
    board: boardBlock(),
    privacy: { appearAs: AppearAs.NAME, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: '2026-12-01T10:00:00.000Z' },
    ...overrides,
  };
}

// Every peer row of a board, whatever list it sits in
function peerRowsOf(board) {
  return [...board.podium, ...board.club100.members, ...board.neighbors, ...board.entering, ...board.items];
}

// One item of GET /my/challenges with the given consistency block
function listItem(name, consistency) {
  return {
    id: '0b0f6a52-6f0e-4c58-9d0e-2f1f5a7b9c02',
    name,
    format: ChallengeFormat.WEEKS,
    status: ChallengeStatus.ACTIVE,
    startDate: '2026-11-23',
    endDate: '2026-12-20',
    weeks: 4,
    currentWeek: 3,
    participantCount: 6,
    consistency,
  };
}

// The student's figures in a list item, with the given faixa
function listConsistency(faixa) {
  return { visibility: ChallengeVisibility.FULL, position: 3, total: 5, faixa, average: 80 };
}

// Body of GET /my/consistency-ranking with a highlighted championship in the given faixa
function overviewPayload(faixa) {
  return {
    state: StudentOverviewState.OK,
    week: meBlock().week,
    highlight: {
      challengeId: '0b0f6a52-6f0e-4c58-9d0e-2f1f5a7b9c03',
      name: 'Verão 2027',
      visibility: ChallengeVisibility.FULL,
      position: 3,
      total: 5,
      faixa,
      average: 80,
    },
    othersCount: 0,
    privacy: { appearAs: AppearAs.NAME, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: '2026-12-01T10:00:00.000Z' },
  };
}

describe('consistency labels of the student championship responses', () => {
  describe.each(LOCALES)('%s locale file', (_language, locale) => {
    it.each(NAMESPACE_ENUMS)('should hold a non-empty label for every value of categorical.%s', (namespace, enumeration) => {
      for (const value of Object.values(enumeration)) {
        expect(labelIn(locale, namespace, value), `${namespace}.${value}`).toEqual(expect.any(String));
        expect(labelIn(locale, namespace, value).trim().length, `${namespace}.${value}`).toBeGreaterThan(0);
      }
    });
  });

  it.each(NAMESPACE_ENUMS)('should translate categorical.%s instead of repeating the pt-BR labels in en-US', (namespace) => {
    expect(ptBR.categorical[namespace]).toBeDefined();
    expect(enUS.categorical[namespace]).toBeDefined();
    expect(enUS.categorical[namespace]).not.toEqual(ptBR.categorical[namespace]);
  });

  describe.each(LOCALES)('GET /my/challenges/:id/consistency in %s (my-consistency-ranking-route.schema.js)', (language, locale) => {
    it('should add pillarLabel to every pillar of the live week', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(language));

      expect(body.me.week.pillars).toHaveLength(Object.values(Pillar).length);
      for (const row of body.me.week.pillars) {
        expect(row.pillarLabel, row.pillar).toEqual(expect.any(String));
        expect(row.pillarLabel, row.pillar).toBe(labelIn(locale, PILLAR_NAMESPACE, row.pillar));
      }
    });

    it('should add pillarLabel to every effective weight', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(language));

      expect(body.me.effectiveWeights).toHaveLength(Object.values(Pillar).length);
      for (const row of body.me.effectiveWeights) {
        expect(row.pillarLabel, row.pillar).toEqual(expect.any(String));
        expect(row.pillarLabel, row.pillar).toBe(labelIn(locale, PILLAR_NAMESPACE, row.pillar));
      }
    });

    it.each(Object.values(WeekStatus))('should add statusLabel to a live week with status %s', (status) => {
      const payload = boardPayload();
      payload.me.week.status = status;

      const body = respond(BOARD_SCHEMA, payload, languageHeader(language));

      expect(body.me.week.statusLabel).toEqual(expect.any(String));
      expect(body.me.week.statusLabel).toBe(labelIn(locale, WEEK_STATUS_NAMESPACE, status));
    });

    it('should add statusLabel to every week of the strip', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(language));

      expect(body.me.weekStrip).toHaveLength(Object.values(WeekStripStatus).length);
      for (const week of body.me.weekStrip) {
        expect(week.statusLabel, week.status).toEqual(expect.any(String));
        expect(week.statusLabel, week.status).toBe(labelIn(locale, WEEK_STRIP_STATUS_NAMESPACE, week.status));
      }
    });

    it.each(Object.values(Faixa))('should keep the raw faixa %s on me without a faixaLabel', (faixa) => {
      const payload = boardPayload();
      payload.me.faixa = faixa;

      const body = respond(BOARD_SCHEMA, payload, languageHeader(language));

      expect(body.me.faixa).toBe(faixa);
      expect(body.me).not.toHaveProperty(FAIXA_LABEL_KEY);
    });

    it.each([
      ['board.podium', (board) => board.podium],
      ['board.club100.members', (board) => board.club100.members],
      ['board.neighbors', (board) => board.neighbors],
      ['board.entering', (board) => board.entering],
      ['board.items', (board) => board.items],
    ])('should keep the raw faixa on every row of %s without a faixaLabel', (_path, rowsOf) => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(language));
      const rows = rowsOf(body.board);

      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(Object.values(Faixa), row.key).toContain(row.faixa);
        expect(row, row.key).not.toHaveProperty(FAIXA_LABEL_KEY);
      }
    });
  });

  describe('GET /my/challenges/:id/consistency language and null handling', () => {
    it('should answer the pt-BR labels when the app-language header is missing', () => {
      const body = respond(BOARD_SCHEMA, boardPayload());

      expect(body.me.week.statusLabel).toBe(labelIn(ptBR, WEEK_STATUS_NAMESPACE, WeekStatus.VALID));
      expect(body.me.week.pillars[0].pillarLabel).toBe(labelIn(ptBR, PILLAR_NAMESPACE, body.me.week.pillars[0].pillar));
    });

    it('should answer the pt-BR labels for an unknown app-language', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader('xx-XX'));

      expect(body.me.week.statusLabel).toEqual(expect.any(String));
      expect(body.me.week.statusLabel).toBe(labelIn(ptBR, WEEK_STATUS_NAMESPACE, WeekStatus.VALID));
    });

    it('should keep a null faixa on me without a faixaLabel', () => {
      const payload = boardPayload();
      payload.me.faixa = null;

      const body = respond(BOARD_SCHEMA, payload);

      expect(body.me).toHaveProperty('faixa', null);
      expect(body.me).not.toHaveProperty(FAIXA_LABEL_KEY);
    });

    it('should keep a null faixa on a peer row without a faixaLabel', () => {
      const payload = boardPayload();
      payload.board.items = [peerRow(null, null)];
      payload.board.neighbors = [peerRow(null, null)];

      const body = respond(BOARD_SCHEMA, payload);

      for (const row of [body.board.items[0], body.board.neighbors[0]]) {
        expect(row).toHaveProperty('faixa', null);
        expect(row).not.toHaveProperty(FAIXA_LABEL_KEY);
      }
    });

    it('should keep the raw faixa without a faixaLabel when the podium and the Clube 100% are null', () => {
      const body = respond(BOARD_SCHEMA, boardPayload({ board: { ...boardBlock(), podium: null, club100: null } }));

      expect(body.board.podium).toBeNull();
      expect(body.board.club100).toBeNull();
      expect(body.board.items[0].faixa).toBe(Faixa.FULL);
      expect(body.board.items[0]).not.toHaveProperty(FAIXA_LABEL_KEY);
    });

    it('should label the strip and the weights when there is no live week', () => {
      const payload = boardPayload();
      payload.me.week = null;

      const body = respond(BOARD_SCHEMA, payload);

      expect(body.me.week).toBeNull();
      expect(body.me.weekStrip[0].statusLabel).toEqual(expect.any(String));
      expect(body.me.effectiveWeights[0].pillarLabel).toEqual(expect.any(String));
      expect(body.me.weekStrip[0].statusLabel).toBe(labelIn(ptBR, WEEK_STRIP_STATUS_NAMESPACE, body.me.weekStrip[0].status));
      expect(body.me.effectiveWeights[0].pillarLabel).toBe(labelIn(ptBR, PILLAR_NAMESPACE, body.me.effectiveWeights[0].pillar));
    });

    it('should keep me and board null for a scheduled championship', () => {
      const body = respond(BOARD_SCHEMA, boardPayload({ me: null, board: null }));

      expect(body.me).toBeNull();
      expect(body.board).toBeNull();
    });

    it('should keep every raw enum value as the service returned it', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(EN_US));
      const raw = boardPayload();

      expect(body.me.faixa).toBe(raw.me.faixa);
      expect(body.me.week.status).toBe(raw.me.week.status);
      expect(body.me.week.pillars.map((row) => row.pillar)).toEqual(Object.values(Pillar));
      expect(body.me.weekStrip.map((week) => week.status)).toEqual(Object.values(WeekStripStatus));
      expect(body.me.effectiveWeights.map((row) => row.pillar)).toEqual(Object.values(Pillar));
      expect(peerRowsOf(body.board).map((row) => row.faixa)).toEqual(peerRowsOf(raw.board).map((row) => row.faixa));
    });

    it('should not add a label to visibility or appearAs', () => {
      const body = respond(BOARD_SCHEMA, boardPayload(), languageHeader(EN_US));

      expect(body).not.toHaveProperty('visibilityLabel');
      expect(body.privacy).not.toHaveProperty('appearAsLabel');
    });
  });

  describe('GET /my/challenges (challenge-route.schema.js)', () => {
    it.each(LOCALES)('should keep the raw faixa of every item without a faixaLabel in %s', (language) => {
      const payload = Object.values(Faixa).map((faixa) => listItem(`Campeonato ${faixa}`, listConsistency(faixa)));

      const body = respond(LIST_SCHEMA, payload, languageHeader(language));

      expect(body.map((item) => item.consistency.faixa)).toEqual(Object.values(Faixa));
      for (const item of body) {
        expect(item.consistency, item.consistency.faixa).not.toHaveProperty(FAIXA_LABEL_KEY);
      }
    });

    it('should keep a null faixa without a faixaLabel', () => {
      const [item] = respond(LIST_SCHEMA, [listItem('Verão 2027', { ...listConsistency(null), visibility: ChallengeVisibility.OFF })]);

      expect(item.consistency).toHaveProperty('faixa', null);
      expect(item.consistency).not.toHaveProperty(FAIXA_LABEL_KEY);
    });

    it('should keep a null consistency null', () => {
      const [item] = respond(LIST_SCHEMA, [listItem('Agendado', null)]);

      expect(item.consistency).toBeNull();
    });

    it('should not add a label to the consistency visibility', () => {
      const [item] = respond(LIST_SCHEMA, [listItem('Verão 2027', listConsistency(Faixa.STEADY))], languageHeader(EN_US));

      expect(item.consistency).not.toHaveProperty('visibilityLabel');
    });
  });

  describe('GET /my/consistency-ranking highlight (my-consistency-ranking-route.schema.js)', () => {
    it.each(LOCALES)('should keep the raw faixa of the highlight without a faixaLabel in %s', (language) => {
      const body = respond(OVERVIEW_SCHEMA, overviewPayload(Faixa.STEADY), languageHeader(language));

      expect(body.highlight.faixa).toBe(Faixa.STEADY);
      expect(body.highlight).not.toHaveProperty(FAIXA_LABEL_KEY);
    });

    it('should keep a null faixa of the highlight without a faixaLabel', () => {
      const body = respond(OVERVIEW_SCHEMA, overviewPayload(null));

      expect(body.highlight).toHaveProperty('faixa', null);
      expect(body.highlight).not.toHaveProperty(FAIXA_LABEL_KEY);
    });
  });
});
