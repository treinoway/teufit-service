import {
  CollaboratorArea,
  COLLABORATOR_AI_LEVELS,
  collaboratorAreaValues,
  collaborationStatusValues,
  collaboratorLevelValues,
} from '../../src/constants/collaborator.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { errorResponseSchema } from './error-response.schema.js';

export const collaboratorTags = ['Collaborators'];
export const security = [{ bearerAuth: [] }];

const nullableString = { type: 'string', nullable: true };
const nullableDateTime = { type: 'string', format: 'date-time', nullable: true };

// Level accepted for one area (the ai area has no view level).
function levelSchemaOf(area) {
  return { type: 'string', enum: area === CollaboratorArea.AI ? [...COLLABORATOR_AI_LEVELS] : [...collaboratorLevelValues] };
}

const levelProperties = Object.fromEntries(collaboratorAreaValues.map((area) => [area, levelSchemaOf(area)]));

// Request permissions: known areas are checked here; unknown areas are refused by the service (400 validation.failed).
export const permissionsInputSchema = {
  type: 'object',
  description: `Map area -> level (${collaboratorLevelValues.join(' | ')}; ai only none | edit, and ai: edit requires students: edit, library: edit and anamneses at least view). Missing areas default to none.`,
  properties: levelProperties,
};

export const permissionsSchema = {
  type: 'object',
  description: 'Full map area -> level (every area present).',
  properties: levelProperties,
  additionalProperties: false,
};

export const collaborationIdParamsSchema = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
};

export const collaborationStatusSchema = { type: 'string', enum: [...collaborationStatusValues] };

export const ownerSchema = {
  type: 'object',
  properties: { name: nullableString, avatarUrl: nullableString },
  additionalProperties: false,
};

export const planLimitsSchema = {
  type: 'object',
  properties: {
    studentCap: { type: ['integer', 'null'], description: 'null means unlimited' },
    aiActionsPerStudent: { type: ['integer', 'null'], description: 'null means unlimited' },
    aiActionsTrainerCap: { type: ['integer', 'null'], description: 'null means unlimited' },
    branding: { type: 'boolean' },
    championships: { type: 'boolean' },
    collaboratorCap: { type: 'integer', minimum: 0 },
  },
  additionalProperties: false,
};

export const ownerPlanSchema = {
  type: 'object',
  properties: {
    tier: { type: 'string', enum: Object.values(PLATFORM_PLAN_TIERS) },
    limits: planLimitsSchema,
  },
  additionalProperties: false,
};

// Collaboration as the collaborator sees it (GET /my/collaborations items, accept answer).
export const myCollaborationSchema = {
  type: 'object',
  required: ['id', 'status', 'owner', 'permissions', 'ownerPlanActive', 'ownerPlan'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: collaborationStatusSchema,
    owner: ownerSchema,
    permissions: permissionsSchema,
    ownerPlanActive: { type: 'boolean', description: 'False once the owner left DIAMOND/BETA: acting answers 403 collaborator.ownerPlanInactive' },
    ownerPlan: ownerPlanSchema,
    acceptedAt: nullableDateTime,
    lastActiveAt: nullableDateTime,
  },
  additionalProperties: false,
};

// Answer of a decline or a leave.
export const collaborationStatusAnswerSchema = {
  type: 'object',
  required: ['id', 'status'],
  properties: { id: { type: 'string', format: 'uuid' }, status: collaborationStatusSchema },
  additionalProperties: false,
};

// Error responses shared by the authenticated collaborator routes.
export const authenticatedErrorResponses = {
  401: errorResponseSchema,
  403: errorResponseSchema,
  500: errorResponseSchema,
};
