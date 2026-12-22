import { errorResponseSchema, badRequestErrorResponseSchema } from './error-response.schema.js';
import {
  CHALLENGE_DESCRIPTION_MAX_LENGTH,
  challengeFormatValues,
  challengeOwnerTypeValues,
  challengeParticipantModeValues,
  challengeStatusValues,
  challengeVisibilityValues,
} from '../../src/constants/challenge.js';
import { Faixa, WeekStatus, badgeTypeValues, pillarValues } from '../../src/constants/consistency-ranking.js';
import { i18nField } from '../../src/i18n/schema-helpers.js';

const authHeaders = {
  type: 'object',
  required: ['authorization'],
  properties: {
    authorization: { type: 'string', description: 'Bearer access token' },
  },
};

// ─── Shared shapes ─────────────────────────────────────────────────────────────

const challengeSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    trainerId: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    startDate: { type: 'string', format: 'date' },
    endDate: { type: 'string', format: 'date' },
    ...i18nField('status', 'challengeStatus'),
    ...i18nField('participantMode', 'challengeParticipantMode'),
    filterCriteria: { type: 'object', additionalProperties: true, nullable: true },
    cancelledAt: { type: 'string', format: 'date-time', nullable: true },
    participantCount: { type: 'integer' },
    // Per-challenge gamification config (snapshotted at create-time)
    ptsWorkoutCompleted: { type: 'integer', nullable: true },
    ptsStreak7Days: { type: 'integer', nullable: true },
    ptsStreak30Days: { type: 'integer', nullable: true },
    ptsDailyCheckin: { type: 'integer', nullable: true },
    ptsEvolutionRecord: { type: 'integer', nullable: true },
    ptsWorkoutFeedback: { type: 'integer', nullable: true },
    dailyPointsCap: { type: 'integer', nullable: true },
    anonymousRanking: { type: 'boolean' },
    format: { type: 'string', enum: challengeFormatValues, description: '"dates" (free dates, points only) or "weeks" (Monday start, whole weeks, consistency standings)' },
    weeks: { type: 'integer', nullable: true, description: 'Number of weeks; weekly format only' },
    currentWeek: { type: 'integer', nullable: true, description: 'Running week number ("Semana X de Y"); weekly format while running' },
    minPodiumWeeks: { type: 'integer', nullable: true, description: 'Valid weeks needed for the podium; weekly format only' },
    description: { type: 'string', nullable: true },
    visibility: { type: 'string', enum: challengeVisibilityValues },
    ownerType: { type: 'string', enum: challengeOwnerTypeValues },
    closeRequestedAt: { type: 'string', format: 'date-time', nullable: true, description: 'When the trainer asked to end it early' },
    closedAt: { type: 'string', format: 'date-time', nullable: true, description: 'When the final standings were frozen' },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const pillarWeightsSchema = {
  type: 'object',
  properties: Object.fromEntries(pillarValues.map((pillar) => [pillar, { type: 'integer', minimum: 0, maximum: 100 }])),
};

const participantPreviewSchema = {
  type: 'object',
  properties: {
    studentId: { type: 'string', format: 'uuid' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true },
  },
};

// Trainer view of a championship: the shared shape plus its scoring rule and, in the list, the participants preview
const trainerChallengeSchema = {
  type: 'object',
  properties: {
    ...challengeSchema.properties,
    weights: {
      ...pillarWeightsSchema,
      nullable: true,
      description: 'Pillar weights of a weekly championship (sum 100); null in the dates format',
    },
    activePillars: {
      type: 'array',
      items: { type: 'string', enum: pillarValues },
      description: 'Active pillars of a weekly championship; empty in the dates format',
    },
    participantsPreview: {
      type: 'array',
      items: participantPreviewSchema,
      description: 'List only: up to 4 participants by join order',
    },
  },
};

const challengeDescriptionBodyField = {
  type: 'string',
  maxLength: CHALLENGE_DESCRIPTION_MAX_LENGTH,
  nullable: true,
};

const weeklyScheduleBodyFields = {
  startWeek: {
    type: 'string',
    format: 'date',
    description: 'Weekly format: start Monday (YYYY-MM-DD, trainer time zone), the current week or a later one',
  },
  weeks: { type: 'integer', description: 'Weekly format: 1 to 12 weeks' },
  minPodiumWeeks: {
    type: 'integer',
    description: 'Weekly format: valid weeks needed for the podium, 1 to min(4, weeks); defaults to the trainer ranking config',
  },
};

// Loose on purpose: the service validates the rule and answers 400 challenge.scoringRule.invalid with details.field (CPD-08)
const scoringRuleBodyFields = {
  weights: {
    type: 'object',
    properties: Object.fromEntries(pillarValues.map((pillar) => [pillar, { type: 'number' }])),
    description: 'Weekly format: weight of each of the five pillars, integers 0 to 100 summing 100; sent with activePillars, or both omitted to copy the trainer ranking config on creation',
  },
  activePillars: {
    type: 'array',
    items: { type: 'string' },
    description: `Weekly format: non-empty list of distinct pillars (${pillarValues.join(', ')})`,
  },
};

const challengePtsOverrideBodyFields = {
  ptsWorkoutCompleted: { type: 'integer', minimum: 0, nullable: true },
  ptsStreak7Days: { type: 'integer', minimum: 0, nullable: true },
  ptsStreak30Days: { type: 'integer', minimum: 0, nullable: true },
  ptsDailyCheckin: { type: 'integer', minimum: 0, nullable: true },
  ptsEvolutionRecord: { type: 'integer', minimum: 0, nullable: true },
  ptsWorkoutFeedback: { type: 'integer', minimum: 0, nullable: true },
  dailyPointsCap: { type: 'integer', minimum: 1, nullable: true },
  anonymousRanking: { type: 'boolean' },
};

const filterCriteriaBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    gender: { type: 'string' },
    minAge: { type: 'integer', minimum: 0, maximum: 120 },
    maxAge: { type: 'integer', minimum: 0, maximum: 120 },
    city: { type: 'string' },
    state: { type: 'string' },
  },
};

const rankingEntrySchema = {
  type: 'object',
  properties: {
    position: { type: 'integer' },
    studentId: { type: 'string', format: 'uuid' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true },
    points: { type: 'integer' },
  },
};

const trainerRankingEntrySchema = {
  type: 'object',
  properties: {
    ...rankingEntrySchema.properties,
    workouts: { type: 'integer', description: 'Completed workouts in the challenge window' },
    bonusPoints: { type: 'integer', description: 'Points from trainer bonuses' },
    pointsThisWeek: { type: 'integer', description: 'Points since Monday 00:00 in the trainer time zone' },
    streakDays: { type: 'integer', description: 'Consecutive days with a completed workout, ending today or yesterday' },
  },
};

const participantEntrySchema = {
  type: 'object',
  properties: {
    id: { type: 'string', format: 'uuid' },
    studentId: { type: 'string', format: 'uuid' },
    firstName: { type: 'string', nullable: true },
    lastName: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true },
    addedAt: { type: 'string', format: 'date-time' },
  },
};

// ─── Trainer challenge schemas ─────────────────────────────────────────────────

export const createChallengeSchema = {
  tags: ['challenges'],
  summary: 'Create a challenge and snapshot participants and gamification config',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['name', 'participantMode'],
    additionalProperties: false,
    description: 'Without `format: "weeks"` the challenge uses free dates and needs startDate and endDate. Any owner type sent is ignored.',
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 },
      startDate: { type: 'string', format: 'date', description: 'Dates format only (required there)' },
      endDate: { type: 'string', format: 'date', description: 'Dates format only (required there)' },
      format: { type: 'string', enum: challengeFormatValues },
      ...weeklyScheduleBodyFields,
      ...scoringRuleBodyFields,
      description: challengeDescriptionBodyField,
      visibility: { type: 'string', enum: challengeVisibilityValues },
      participantMode: { type: 'string', enum: challengeParticipantModeValues },
      filter: filterCriteriaBodySchema,
      studentIds: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
      },
      // Optional per-challenge pts overrides (override trainer template)
      ...challengePtsOverrideBodyFields,
    },
  },
  response: {
    201: trainerChallengeSchema,
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    422: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const listChallengesSchema = {
  tags: ['challenges'],
  summary: 'List trainer challenges with optional status filter',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  querystring: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: challengeStatusValues },
    },
  },
  response: {
    200: { type: 'array', items: trainerChallengeSchema },
    401: errorResponseSchema,
    403: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getChallengeSchema = {
  tags: ['challenges'],
  summary: 'Get a challenge detail',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: trainerChallengeSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const updateChallengeSchema = {
  tags: ['challenges'],
  summary: 'Update a challenge; weekly format: every field while scheduled, only name, description, anonymous ranking and visibility while running',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 100 },
      startDate: { type: 'string', format: 'date' },
      endDate: { type: 'string', format: 'date' },
      ...weeklyScheduleBodyFields,
      ...scoringRuleBodyFields,
      description: challengeDescriptionBodyField,
      visibility: { type: 'string', enum: challengeVisibilityValues },
      ...challengePtsOverrideBodyFields,
    },
  },
  response: {
    200: trainerChallengeSchema,
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const cancelChallengeSchema = {
  tags: ['challenges'],
  summary: 'Cancel a challenge',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: trainerChallengeSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const deleteChallengeSchema = {
  tags: ['challenges'],
  summary: 'Hard-delete a challenge (only scheduled)',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    204: { type: 'null' },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getChallengeRankingSchema = {
  tags: ['challenges'],
  summary: 'Get challenge leaderboard (trainer)',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: { type: 'array', items: trainerRankingEntrySchema },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const listParticipantsSchema = {
  tags: ['challenges'],
  summary: 'List participants in a challenge',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: { type: 'array', items: participantEntrySchema },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const addParticipantsSchema = {
  tags: ['challenges'],
  summary: 'Bulk-add participants to a challenge',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  body: {
    type: 'object',
    required: ['studentIds'],
    additionalProperties: false,
    properties: {
      studentIds: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
        minItems: 1,
      },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        added: { type: 'integer' },
        participantCount: { type: 'integer' },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const removeParticipantSchema = {
  tags: ['challenges'],
  summary: 'Remove a participant from a challenge',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id', 'studentId'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      studentId: { type: 'string', format: 'uuid' },
    },
  },
  response: {
    204: { type: 'null' },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const previewParticipantsSchema = {
  tags: ['challenges'],
  summary: 'Preview which students would match a participant filter',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  body: {
    type: 'object',
    required: ['mode'],
    additionalProperties: false,
    properties: {
      mode: { type: 'string', enum: challengeParticipantModeValues },
      filter: filterCriteriaBodySchema,
      studentIds: {
        type: 'array',
        items: { type: 'string', format: 'uuid' },
      },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        studentIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
        count: { type: 'integer' },
      },
    },
    400: badRequestErrorResponseSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── Trainer weekly championship schemas ───────────────────────────────────────

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

export const closeChallengeSchema = {
  tags: ['challenges'],
  summary: 'End a running weekly championship early: the running week becomes the last one and it closes at that week close',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: idParams,
  response: {
    200: {
      type: 'object',
      properties: {
        ...challengeSchema.properties,
        closesAt: { type: 'string', format: 'date-time', description: 'Close instant of the running week, when the championship closes' },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── Trainer: championship summary (F4) ───────────────────────────────────────

const MAX_CONGRATULATED_STUDENTS = 500;
const MAX_CONGRATULATED_BADGES = 500;

// One seal line of the summary with the student's final position and streak (GAM-30)
const summarySealSchema = {
  type: 'object',
  properties: {
    badgeId: { type: 'string', format: 'uuid' },
    studentId: { type: 'string', format: 'uuid' },
    displayName: { type: 'string', description: 'First name and initial of the last name' },
    initials: { type: 'string' },
    type: { type: 'string', enum: badgeTypeValues },
    level: { type: 'integer', nullable: true, description: 'Sequência or Marco level' },
    detail: {
      type: 'object',
      nullable: true,
      description: 'Pódio: { position }; Maior evolução: { before, after, rise }',
      properties: {
        position: { type: 'integer' },
        before: { type: 'number' },
        after: { type: 'number' },
        rise: { type: 'number' },
      },
    },
    position: { type: 'integer', nullable: true, description: 'Final position; null outside the ranking' },
    tied: { type: 'boolean', description: 'The final position is shared ("2º lugar dividido")' },
    streak: { type: 'integer', nullable: true, description: 'Streak frozen at the close' },
    congratulatedAt: { type: 'string', format: 'date-time', nullable: true },
  },
};

const summaryResponseSchema = {
  type: 'object',
  properties: {
    challengeId: { type: 'string', format: 'uuid' },
    name: { type: 'string' },
    startDate: { type: 'string', format: 'date' },
    endDate: { type: 'string', format: 'date' },
    weeks: { type: 'integer', description: 'N: championship weeks, also the weeks before compared' },
    closedAt: { type: 'string', format: 'date-time' },
    seenAt: { type: 'string', format: 'date-time', nullable: true, description: 'First time the trainer saw the summary; null opens the modal' },
    rankedCount: { type: 'integer', description: 'Classified participants' },
    average: { type: 'number', nullable: true, description: 'Mean of the classified averages, championship weights' },
    beforeAverage: { type: 'number', nullable: true, description: 'Mean of their averages in the N weeks before the start, championship weights; null without a valid week before' },
    fullCount: { type: 'integer', description: 'Students with Campeonato 100%' },
    biggestEvolution: {
      type: 'object',
      nullable: true,
      properties: {
        rise: { type: 'number' },
        students: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              studentId: { type: 'string', format: 'uuid' },
              displayName: { type: 'string' },
              initials: { type: 'string' },
              before: { type: 'number' },
              after: { type: 'number' },
            },
          },
        },
      },
    },
    full: { type: 'array', items: summarySealSchema, description: 'Campeonato 100% seals, by position' },
    others: { type: 'array', items: summarySealSchema, description: 'Pódio, Maior evolução, then Sequência and Marco earned in the championship weeks' },
    pendingCount: { type: 'integer', description: 'Students with a seal not congratulated yet ("Parabenizar os N")' },
  },
};

const summaryErrors = {
  401: errorResponseSchema,
  403: errorResponseSchema,
  404: errorResponseSchema,
  409: errorResponseSchema,
  500: errorResponseSchema,
};

export const getChampionshipSummarySchema = {
  tags: ['challenges'],
  summary: 'Summary of a closed weekly championship for its trainer: averages, 100% students and the other seals (GAM-28 to GAM-30)',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: idParams,
  response: { 200: summaryResponseSchema, ...summaryErrors },
};

export const markChampionshipSummarySeenSchema = {
  tags: ['challenges'],
  summary: 'Store the first time the trainer saw the championship summary',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: idParams,
  response: {
    200: { type: 'object', properties: { seenAt: { type: 'string', format: 'date-time' } } },
    ...summaryErrors,
  },
};

export const congratulateChampionshipSchema = {
  tags: ['challenges'],
  summary: 'Parabenizar: push the congratulation to the listed students, the given seal lines or all not yet congratulated, and mark their seals (GAM-31, GAM-32)',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: idParams,
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      studentIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CONGRATULATED_STUDENTS,
        items: { type: 'string', format: 'uuid' },
        description: 'Students to congratulate; each must hold a seal of the summary',
      },
      badgeIds: {
        type: 'array',
        minItems: 1,
        maxItems: MAX_CONGRATULATED_BADGES,
        items: { type: 'string', format: 'uuid' },
        description: 'Seal lines of the summary (badgeId) to congratulate: one push per student naming the seal of the line (the highest, 100% > Pódio > Maior evolução > Sequência > Marco, when a student has several), marking only these lines (GAM-31)',
      },
      all: { type: 'boolean', description: 'true: every student with a seal not congratulated yet' },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        congratulatedStudentIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'Pushed and marked' },
        failedStudentIds: { type: 'array', items: { type: 'string', format: 'uuid' }, description: 'No device or FCM failure; left unmarked to try again' },
      },
    },
    400: badRequestErrorResponseSchema,
    503: errorResponseSchema,
    ...summaryErrors,
  },
};

const consistencyEnteringSchema = {
  type: 'object',
  nullable: true,
  description: 'Present while the participant lacks the valid weeks for the podium',
  properties: {
    validWeeks: { type: 'integer' },
    required: { type: 'integer' },
  },
};

const challengeConsistencyRowSchema = {
  type: 'object',
  properties: {
    studentId: { type: 'string', format: 'uuid' },
    name: { type: 'string', description: 'Full name, also with anonymous ranking on' },
    displayName: { type: 'string', description: 'First name and initial of the last name' },
    initials: { type: 'string' },
    position: { type: 'integer', nullable: true, description: 'Null for participants still entering' },
    eligible: { type: 'boolean' },
    faixa: { type: 'string', enum: Object.values(Faixa) },
    average: { type: 'number', nullable: true, description: 'Average over the championship valid weeks' },
    validWeeks: { type: 'integer' },
    weeks100: { type: 'integer' },
    weeksAt100: { type: 'integer' },
    streak: { type: 'integer' },
    jokerUsed: { type: 'boolean', description: 'The student spent a joker in a week counted in the championship ("coringa usado no campeonato"); absent on the final standings of a closed championship' },
    currentWeekScore: { type: 'number', nullable: true, description: 'Partial score of the running week; null once closed' },
    weekStatus: { type: 'string', enum: Object.values(WeekStatus), nullable: true },
    entering: consistencyEnteringSchema,
    weeksMissing: { type: 'integer', description: 'Valid weeks still missing for the podium' },
  },
};

const consistencySummarySchema = {
  type: 'object',
  description: 'Numbers of the consistency cards',
  properties: {
    classified: { type: 'integer', description: 'Participants with a podium position' },
    entering: { type: 'integer', description: 'Participants still entering' },
    leaderAverage: { type: 'number', nullable: true, description: 'Average of the 1st place' },
    leaderLead: { type: 'number', nullable: true, description: 'Average of the 1st minus the 2nd; null with fewer than 2 classified' },
    championshipAverage: { type: 'number', nullable: true, description: 'Mean of the classified averages' },
  },
};

export const getChallengeConsistencySchema = {
  tags: ['challenges'],
  summary: 'Consistency standings of a weekly championship: empty while scheduled, live while running, frozen once closed',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: idParams,
  response: {
    200: {
      type: 'object',
      properties: {
        challenge: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            name: { type: 'string' },
            description: { type: 'string', nullable: true },
            startDate: { type: 'string', format: 'date' },
            endDate: { type: 'string', format: 'date' },
            weeks: { type: 'integer' },
            minPodiumWeeks: { type: 'integer' },
            anonymousRanking: { type: 'boolean' },
            visibility: { type: 'string', enum: challengeVisibilityValues },
            closeRequestedAt: { type: 'string', format: 'date-time', nullable: true },
            closedAt: { type: 'string', format: 'date-time', nullable: true },
            participantCount: { type: 'integer' },
          },
        },
        ...i18nField('status', 'challengeStatus'),
        currentWeek: { type: 'integer', nullable: true, description: 'Week number while running; the number of weeks once closed' },
        closesAt: { type: 'string', format: 'date-time', nullable: true, description: 'Close instant of the running week' },
        rows: { type: 'array', items: challengeConsistencyRowSchema },
        entering: { type: 'array', items: challengeConsistencyRowSchema },
        summary: consistencySummarySchema,
        privacyCounts: {
          type: 'object',
          description: 'How the participants appear in the app: by name, as "Aluno do time" by choice, or still to answer the privacy term',
          properties: {
            name: { type: 'integer' },
            anonymous: { type: 'integer' },
            pending: { type: 'integer' },
          },
        },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    409: errorResponseSchema,
    500: errorResponseSchema,
  },
};

// ─── Student challenge schemas ─────────────────────────────────────────────────

// List item of the student: the shared shape plus the student's consistency in a running or closed weekly championship
const myChallengeListItemSchema = {
  type: 'object',
  properties: {
    ...challengeSchema.properties,
    consistency: {
      type: 'object',
      nullable: true,
      description: 'Weekly format, running or closed: figures of the student as the visibility allows; null otherwise',
      properties: {
        visibility: { type: 'string', enum: challengeVisibilityValues, description: 'Effective visibility: "off" for a minor' },
        position: { type: 'integer', nullable: true },
        total: { type: 'integer', nullable: true },
        faixa: { type: 'string', enum: Object.values(Faixa), nullable: true },
        average: { type: 'number', nullable: true },
      },
    },
  },
};

export const listMyChallengesSchema = {
  tags: ['challenges'],
  summary: 'List challenges the student participates in',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  querystring: {
    type: 'object',
    properties: {
      trainerId: { type: 'string', format: 'uuid' },
      status: { type: 'string', enum: challengeStatusValues },
      format: { type: 'string', enum: challengeFormatValues, description: 'Only championships of this format; the app asks for "weeks"' },
    },
  },
  response: {
    200: { type: 'array', items: myChallengeListItemSchema },
    401: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getMyChallengSchema = {
  tags: ['challenges'],
  summary: 'Get a challenge detail as a participant',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: challengeSchema,
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};

export const getMyChallengeRankingSchema = {
  tags: ['challenges'],
  summary: 'Get challenge ranking from student perspective',
  security: [{ bearerAuth: [] }],
  headers: authHeaders,
  params: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        entries: {
          type: 'array',
          description: 'Weekly championship: the constancy privacy applies ("Aluno do time" without photo when pending, anonymous, minor or anonymous ranking), a colleague carries an opaque studentId, only the own row with visibility "position" and none with "off"',
          items: {
            type: 'object',
            properties: {
              ...rankingEntrySchema.properties,
              isMe: { type: 'boolean', description: 'The requesting student; weekly championships only' },
            },
          },
        },
        myPosition: { type: 'integer', nullable: true, description: 'Null in a weekly championship with visibility "off" or for a minor' },
        myPoints: { type: 'integer' },
      },
    },
    401: errorResponseSchema,
    403: errorResponseSchema,
    404: errorResponseSchema,
    500: errorResponseSchema,
  },
};
