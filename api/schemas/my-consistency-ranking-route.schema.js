/**
 * Schemas of the student consistency routes (F3). The response schemas declare only what a participant may see:
 * peer rows carry no id, e-mail, phone or pillars, and Fastify drops anything else the service returns (APP-40, APP-41).
 */

import { errorResponseSchema, badRequestErrorResponseSchema } from './error-response.schema.js';
import { challengeVisibilityValues } from '../../src/constants/challenge.js';
import {
  AppearAs,
  Faixa,
  StudentOverviewState,
  WeekStatus,
  WeekStripStatus,
  appearAsChoiceValues,
  badgeTypeValues,
  momentKindValues,
  pillarValues,
} from '../../src/constants/consistency-ranking.js';
import { i18nField } from '../../src/i18n/schema-helpers.js';

const authHeaders = {
  type: 'object',
  required: ['authorization'],
  properties: {
    authorization: { type: 'string', description: 'Bearer access token' },
  },
};

// Categorical field and its translated *Label sibling, keeping the enum of the raw value
function enumI18nField(fieldName, namespace, values, extras = {}) {
  const fields = i18nField(fieldName, namespace, extras);
  return { ...fields, [fieldName]: { ...fields[fieldName], enum: values } };
}

const faixaFields = { faixa: { type: 'string', enum: Object.values(Faixa), nullable: true } };

const pillarFields = enumI18nField('pillar', 'consistencyPillar', pillarValues);

const privacySchema = {
  type: 'object',
  description: 'How the student appears to the other participants, one choice for every championship',
  properties: {
    appearAs: { type: 'string', enum: Object.values(AppearAs), description: '"pending" until the student answers the current term version' },
    termVersion: { type: 'string', description: 'Current version of the privacy term' },
    acceptedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const pillarRowSchema = {
  type: 'object',
  properties: {
    ...pillarFields,
    done: { type: 'integer' },
    expected: { type: 'integer' },
    missing: { type: 'integer' },
    complete: { type: 'boolean' },
  },
};

// The student's own live week (only the active, weighted pillars with a target)
const weekBlockSchema = {
  type: 'object',
  nullable: true,
  properties: {
    score: { type: 'number', nullable: true, description: 'Partial score of the week; null without a target' },
    ...enumI18nField('status', 'consistencyWeekStatus', Object.values(WeekStatus)),
    paused: { type: 'boolean' },
    closesAt: { type: 'string', format: 'date-time' },
    pillars: { type: 'array', items: pillarRowSchema },
    missingPhrase: { type: 'string', nullable: true, description: '"Faltam ..." sentence, the complete-week sentence, or null without a target' },
  },
};

const highlightSchema = {
  type: 'object',
  nullable: true,
  description: 'Running weekly championship that ends first; null without one. Figures follow the championship visibility',
  properties: {
    challengeId: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    visibility: { type: 'string', enum: challengeVisibilityValues, description: 'Effective visibility: "off" for a minor' },
    position: { type: 'integer', nullable: true },
    total: { type: 'integer', nullable: true },
    ...faixaFields,
    average: { type: 'number', nullable: true },
  },
};

// A participant as another participant sees them: no id, e-mail, phone or pillars (APP-40, APP-41)
const peerRowProperties = {
  key: { type: 'string', description: 'Opaque key, stable only inside this response' },
  displayName: { type: 'string', description: 'First name and initial of the last name, or "Aluno do time"' },
  initials: { type: 'string' },
  avatarUrl: { type: 'string', nullable: true },
  position: { type: 'integer', nullable: true },
  average: { type: 'number', nullable: true },
  ...faixaFields,
  streak: { type: 'integer' },
  isMe: { type: 'boolean' },
};

const peerRowSchema = { type: 'object', properties: peerRowProperties };

const podiumRowSchema = {
  type: 'object',
  properties: { ...peerRowProperties, shared: { type: 'boolean', description: 'The place is shared ("Nº dividido")' } },
};

const enteringRowSchema = {
  type: 'object',
  properties: {
    ...peerRowProperties,
    validWeeks: { type: 'integer' },
    required: { type: 'integer', nullable: true },
    weeksMissing: { type: 'integer' },
  },
};

const boardSchema = {
  type: 'object',
  nullable: true,
  description: 'Classification of the championship; null unless the visibility is "full"',
  properties: {
    podium: { type: 'array', nullable: true, items: podiumRowSchema, description: 'Null when Clube 100% replaces it' },
    club100: {
      type: 'object',
      nullable: true,
      properties: { total: { type: 'integer' }, members: { type: 'array', items: peerRowSchema } },
    },
    tieSentence: { type: 'string', nullable: true },
    neighbors: { type: 'array', items: peerRowSchema, description: 'The student with up to 2 above and 2 below' },
    entering: { type: 'array', items: enteringRowSchema },
    total: { type: 'integer', description: 'Classified participants' },
    page: { type: 'integer' },
    pageSize: { type: 'integer' },
    totalPages: { type: 'integer' },
    items: { type: 'array', items: peerRowSchema, description: 'One page of the full classified list' },
  },
};

const weekStripItemSchema = {
  type: 'object',
  properties: {
    week: { type: 'integer' },
    weekStart: { type: 'string', format: 'date' },
    ...enumI18nField('status', 'consistencyWeekStripStatus', Object.values(WeekStripStatus)),
    score: { type: 'number', nullable: true },
    jokerUsed: { type: 'boolean', description: 'The joker saved this closed week (shield on the strip)' },
  },
};

const effectiveWeightSchema = {
  type: 'object',
  properties: {
    ...pillarFields,
    weight: { type: 'integer' },
    percent: { type: 'number', description: 'Share of the active weights, one decimal' },
  },
};

const nextBadgeSchema = {
  type: 'object',
  nullable: true,
  description: 'Next Sequência or Marco level; null when every level is reached or the trainer turned seals off',
  properties: {
    type: { type: 'string', enum: badgeTypeValues },
    level: { type: 'integer' },
    current: { type: 'integer' },
    target: { type: 'integer' },
  },
};

const earnedSealSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: badgeTypeValues },
    level: { type: 'integer', nullable: true },
    challengeId: { type: 'string', format: 'uuid', nullable: true, description: 'Championship of a championship seal; null for Sequência and Marco' },
    challengeName: { type: 'string', nullable: true },
    earnedAt: { type: 'string', format: 'date-time' },
  },
};

const progressSealSchema = {
  type: 'object',
  properties: {
    type: { type: 'string', enum: badgeTypeValues },
    level: { type: 'integer' },
    current: { type: 'integer' },
    target: { type: 'integer' },
  },
};

// "Meus selos": every seal of the student (AD-071); null when the trainer turned seals off
const sealsBlockSchema = {
  type: 'object',
  nullable: true,
  properties: {
    earned: { type: 'array', items: earnedSealSchema },
    inProgress: { type: 'array', items: progressSealSchema, description: 'Next Sequência and Marco levels' },
    locked: {
      type: 'array',
      items: { type: 'object', properties: { type: { type: 'string', enum: badgeTypeValues } } },
      description: 'Championship seal types never earned',
    },
  },
};

// "Minha constância": the student's own figures in the championship, hidden as the visibility says
const meSchema = {
  type: 'object',
  nullable: true,
  description: 'Null for a scheduled championship',
  properties: {
    appearsAs: { type: 'string', description: 'Name the others see for the student' },
    position: { type: 'integer', nullable: true },
    total: { type: 'integer', nullable: true },
    ...faixaFields,
    average: { type: 'number', nullable: true },
    weeks100: {
      type: 'object',
      nullable: true,
      properties: { done: { type: 'integer' }, of: { type: 'integer' } },
      description: 'Weeks at 100% out of the closed weeks of the championship',
    },
    streak: { type: 'integer', nullable: true },
    entering: {
      type: 'object',
      nullable: true,
      properties: { validWeeks: { type: 'integer' }, required: { type: 'integer', nullable: true }, weeksMissing: { type: 'integer' } },
    },
    firstPlaceShared: { type: 'integer', nullable: true, description: 'Others sharing the 1st place with the student' },
    week: weekBlockSchema,
    weekStrip: { type: 'array', items: weekStripItemSchema },
    effectiveWeights: { type: 'array', items: effectiveWeightSchema },
    seals: sealsBlockSchema,
    jokerNote: {
      type: 'object',
      nullable: true,
      description: 'Latest strip week the joker saved ("Teu coringa segurou a sequência"); null without one',
      properties: { week: { type: 'integer' }, weekStart: { type: 'string', format: 'date' } },
    },
  },
};

const boardChallengeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    description: { type: 'string', nullable: true },
    ...i18nField('status', 'challengeStatus'),
    startDate: { type: 'string', format: 'date' },
    endDate: { type: 'string', format: 'date' },
    weeks: { type: 'integer' },
    currentWeek: { type: 'integer', nullable: true },
    participantCount: { type: 'integer' },
    closedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

export const getMyConsistencyOverviewSchema = {
  tags: ['consistency-ranking'],
  summary: 'Student overview: live week, highlighted championship, other running championships and the privacy choice',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: {
      type: 'object',
      properties: {
        state: { type: 'string', enum: Object.values(StudentOverviewState), description: '"no_trainer" without an active trainer link' },
        week: weekBlockSchema,
        highlight: highlightSchema,
        othersCount: { type: 'integer', description: 'Other running weekly championships ("+N campeonatos")' },
        privacy: privacySchema,
        streak: {
          type: 'object',
          description: 'Streak card of the home, from the weeks with every trainer; absent without a trainer',
          properties: {
            weeks: { type: 'integer' },
            jokerHeld: { type: 'integer', description: '0 or 1' },
            jokerUsedLastWeek: { type: 'boolean' },
            nextBadge: nextBadgeSchema,
          },
        },
        seals: {
          ...sealsBlockSchema,
          description: '"Meus selos" of the student, with or without an open championship (GAM-25); null when the trainer turned seals off; absent without a trainer',
        },
      },
    },
    401: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const putMyConsistencyPrivacySchema = {
  tags: ['consistency-ranking'],
  summary: 'Store how the student appears to the other participants of every championship',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['appearAs', 'termVersion'],
    additionalProperties: false,
    properties: {
      appearAs: { type: 'string', enum: appearAsChoiceValues },
      termVersion: { type: 'string', description: 'Must be the current term version' },
    },
  },
  response: {
    200: privacySchema,
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getMyChallengeConsistencySchema = {
  tags: ['challenges'],
  summary: 'Consistency classification of a weekly championship as a participant sees it, anonymized and with the visibility applied',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  querystring: {
    type: 'object',
    properties: {
      page: { type: 'integer', minimum: 1, default: 1, description: 'Page of the full classified list, 20 rows each' },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        challenge: boardChallengeSchema,
        visibility: { type: 'string', enum: challengeVisibilityValues, description: 'Effective visibility: "off" for a minor' },
        closesAt: { type: 'string', format: 'date-time', nullable: true, description: 'Close instant of the running week' },
        me: meSchema,
        board: boardSchema,
        privacy: privacySchema,
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

const MAX_MOMENT_KEY_LENGTH = 200;

const sealRefSchema = {
  type: 'object',
  nullable: true,
  properties: {
    type: { type: 'string', enum: badgeTypeValues },
    level: { type: 'integer', nullable: true },
  },
};


// A colleague on the podium or with the biggest evolution, named as the F3 display name (GAM-55): no id or photo
const momentPodiumRowSchema = {
  type: 'object',
  properties: {
    displayName: { type: 'string' },
    position: { type: 'integer', nullable: true },
    average: { type: 'number', nullable: true },
    isMe: { type: 'boolean' },
  },
};

// One moment; week_closed and championship_closed share the object and each fills its own fields (AD-075)
const momentSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: momentKindValues },
    key: { type: 'string', description: 'Send it to the ack route after showing the moment' },
    weekStart: { type: 'string', format: 'date', description: 'week_closed: Monday of the closed week' },
    weekNumber: { type: 'integer', nullable: true, description: 'week_closed: "Semana N" of the highlighted championship or the season' },
    closedAt: { type: 'string', format: 'date-time', description: 'week_closed: when the week closed' },
    ...enumI18nField('status', 'consistencyWeekStatus', Object.values(WeekStatus)),
    score: { type: 'number', nullable: true, description: 'week_closed: percent, with the highlighted championship weights when it holds the week' },
    pillars: { type: 'array', items: pillarRowSchema },
    jokerUsed: { type: 'boolean', description: 'week_closed: the joker held the streak this week' },
    nextTarget: {
      type: 'object',
      nullable: true,
      description: 'week_closed: expected sessions of the running week',
      properties: { workouts: { type: 'integer' }, cardio: { type: 'integer' } },
    },
    highlight: {
      type: 'object',
      nullable: true,
      description: 'week_closed: highlighted championship holding the week; before and after only when its visibility shows the average',
      properties: {
        challengeId: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        visibility: { type: 'string', enum: challengeVisibilityValues },
        before: { type: 'number', nullable: true },
        after: { type: 'number', nullable: true },
      },
    },
    challengeId: { type: 'string', format: 'uuid', description: 'championship_closed' },
    name: { type: 'string', description: 'championship_closed' },
    period: {
      type: 'object',
      properties: { startDate: { type: 'string', format: 'date' }, endDate: { type: 'string', format: 'date' } },
    },
    visibility: { type: 'string', enum: challengeVisibilityValues, description: 'championship_closed: effective visibility, "off" for a minor' },
    position: { type: 'integer', nullable: true },
    ...faixaFields,
    average: { type: 'number', nullable: true },
    weeks100: { type: 'integer' },
    weeksTotal: { type: 'integer' },
    streak: { type: 'integer' },
    jokersUsed: { type: 'integer' },
    newSeal: sealRefSchema,
    nextBadge: nextBadgeSchema,
    podium: { type: 'array', nullable: true, items: momentPodiumRowSchema, description: 'Only with the "full" visibility' },
    club100: { type: 'integer', nullable: true, description: 'Participants who closed at 100%; only with the "full" visibility' },
    biggestEvolution: {
      type: 'object',
      nullable: true,
      properties: {
        displayName: { type: 'string' },
        before: { type: 'number', nullable: true },
        after: { type: 'number', nullable: true },
      },
    },
    shareEnabled: { type: 'boolean', description: 'Show "Compartilhar nos stories"' },
  },
};

export const getMyConsistencyMomentsSchema = {
  tags: ['consistency-ranking'],
  summary: 'Moments the student has not seen: closed championships (name order), then the last closed week, with the visibility applied',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  response: {
    200: {
      type: 'object',
      properties: { moments: { type: 'array', items: momentSchema } },
    },
    401: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const postMyConsistencyMomentAckSchema = {
  tags: ['consistency-ranking'],
  summary: 'Mark a moment as seen; repeating it changes nothing',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['key'],
    additionalProperties: false,
    properties: { key: { type: 'string', minLength: 1, maxLength: MAX_MOMENT_KEY_LENGTH } },
  },
  response: {
    204: { type: 'null', description: 'Done' },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    500: errorResponseSchema,
  },
};
