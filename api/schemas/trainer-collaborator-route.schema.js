import {
  CollaboratorActivityEvent,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  collaboratorAreaValues,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
} from '../../src/constants/collaborator.js';
import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';
import {
  authenticatedErrorResponses,
  collaborationIdParamsSchema,
  collaborationStatusSchema,
  collaboratorTags,
  permissionsInputSchema,
  permissionsSchema,
  security,
} from './collaborator-shared.schema.js';

const nullableString = { type: 'string', nullable: true };
const nullableDateTime = { type: 'string', format: 'date-time', nullable: true };

const ownerOnlyNote = 'Owner only: a collaborator acting with x-teufit-collaboration gets 403 collaborator.routeNotAllowed.';

const collaborationSchema = {
  type: 'object',
  required: ['id', 'email', 'status', 'permissions', 'collaborator', 'invitedAt', 'expiresAt', 'sendCount'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    email: { type: 'string' },
    status: { ...collaborationStatusSchema, description: 'A PENDING invite past its expiry is answered as EXPIRED' },
    permissions: permissionsSchema,
    collaborator: {
      type: 'object',
      nullable: true,
      description: 'The account that accepted; null while pending',
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: nullableString,
        email: nullableString,
        avatarUrl: nullableString,
      },
      additionalProperties: false,
    },
    invitedAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
    acceptedAt: nullableDateTime,
    lastActiveAt: nullableDateTime,
    lastSentAt: { type: 'string', format: 'date-time' },
    sendCount: { type: 'integer' },
  },
  additionalProperties: false,
};

export const listCollaboratorsSchema = {
  tags: collaboratorTags,
  summary: "List the owner's pending, active and expired collaborators",
  description: ownerOnlyNote,
  security,
  response: {
    200: {
      type: 'object',
      properties: { items: { type: 'array', items: collaborationSchema } },
      additionalProperties: false,
    },
    ...authenticatedErrorResponses,
  },
};

export const inviteCollaboratorSchema = {
  tags: collaboratorTags,
  summary: 'Invite a collaborator by email (DIAMOND/BETA owners)',
  description:
    'Creates a PENDING collaboration and emails a link `${WEB_URL}/colaborar?token=...` valid for 7 days. '
    + 'At most 5 pending + active collaborators (409 collaborator.limitReached) and 20 invites per rolling 24 h (429 collaborator.invite.dailyLimit). '
    + `A failed email removes the invite again (502 collaborator.invite.emailSendFailed). ${ownerOnlyNote}`,
  security,
  body: {
    type: 'object',
    required: ['email', 'permissions'],
    additionalProperties: false,
    properties: {
      email: { type: 'string', format: 'email' },
      permissions: permissionsInputSchema,
    },
  },
  response: {
    201: collaborationSchema,
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    409: { description: 'collaborator.limitReached or collaborator.invite.alreadyExists', ...errorResponseSchema },
    422: { description: 'collaborator.invite.selfInvite', ...errorResponseSchema },
    429: { description: 'collaborator.invite.dailyLimit', ...errorResponseSchema },
    502: { description: 'collaborator.invite.emailSendFailed', ...errorResponseSchema },
  },
};

export const updateCollaboratorSchema = {
  tags: collaboratorTags,
  summary: 'Replace the permissions of a pending or active collaborator',
  description: `Missing areas become none; the next acting request uses the new permissions. ${ownerOnlyNote}`,
  security,
  params: collaborationIdParamsSchema,
  body: {
    type: 'object',
    required: ['permissions'],
    additionalProperties: false,
    properties: { permissions: permissionsInputSchema },
  },
  response: {
    200: collaborationSchema,
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    404: { description: 'collaborator.notFound', ...errorResponseSchema },
  },
};

export const removeCollaboratorSchema = {
  tags: collaboratorTags,
  summary: 'Cancel a pending or expired invite (REVOKED) or remove an active collaborator (REMOVED)',
  description: `Works whatever the owner's plan. ${ownerOnlyNote}`,
  security,
  params: collaborationIdParamsSchema,
  response: {
    204: { type: 'null' },
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    404: { description: 'collaborator.notFound', ...errorResponseSchema },
  },
};

export const resendCollaboratorInviteSchema = {
  tags: collaboratorTags,
  summary: 'Send a pending invite again (new link, 7 more days)',
  description:
    'Cooldown 1 h (429 collaborator.invite.resendCooldown with details.retryAfterSeconds), at most 5 sends (409 collaborator.invite.maxSends). '
    + `The previous link stops working. ${ownerOnlyNote}`,
  security,
  params: collaborationIdParamsSchema,
  response: {
    200: collaborationSchema,
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    404: { description: 'collaborator.notFound', ...errorResponseSchema },
    409: { description: 'collaborator.invite.notPending or collaborator.invite.maxSends', ...errorResponseSchema },
    429: { description: 'collaborator.invite.resendCooldown or collaborator.invite.dailyLimit', ...errorResponseSchema },
    502: { description: 'collaborator.invite.emailSendFailed', ...errorResponseSchema },
  },
};

const activityItemSchema = {
  type: 'object',
  required: ['id', 'kind', 'actionLabel', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    kind: { type: 'string', enum: Object.values(CollaboratorActivityKind) },
    event: { type: 'string', nullable: true, enum: [...Object.values(CollaboratorActivityEvent), null], description: 'membership events only' },
    area: { type: 'string', nullable: true, enum: [...collaboratorAreaValues, null] },
    verb: { type: 'string', nullable: true, enum: [...Object.values(CollaboratorActivityVerb), null] },
    statusCode: { type: 'integer', nullable: true, description: '2xx for a done write, 403 for a denied attempt' },
    actionLabel: { type: 'string', description: 'Localized label (app-language), e.g. "Alterou · Alunos"' },
    studentId: { type: 'string', format: 'uuid', nullable: true },
    studentName: nullableString,
    createdAt: { type: 'string', format: 'date-time' },
  },
  additionalProperties: false,
};

export const listCollaboratorActivitySchema = {
  tags: collaboratorTags,
  summary: 'Activity of one collaborator, newest first',
  description: `Acting writes (and denied attempts) plus membership events, cursor-paginated. ${ownerOnlyNote}`,
  security,
  params: collaborationIdParamsSchema,
  querystring: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cursor: { type: 'string', format: 'uuid', description: 'nextCursor of the previous page' },
      limit: {
        type: 'integer',
        minimum: 1,
        maximum: COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
        default: COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT,
      },
    },
  },
  response: {
    200: {
      type: 'object',
      required: ['items', 'nextCursor'],
      properties: {
        items: { type: 'array', items: activityItemSchema },
        nextCursor: { type: 'string', nullable: true },
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    404: { description: 'collaborator.notFound', ...errorResponseSchema },
  },
};
