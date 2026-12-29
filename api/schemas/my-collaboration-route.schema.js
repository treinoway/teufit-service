import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';
import {
  authenticatedErrorResponses,
  collaborationIdParamsSchema,
  collaborationStatusAnswerSchema,
  collaborationStatusSchema,
  collaboratorTags,
  myCollaborationSchema,
  ownerSchema,
  permissionsSchema,
  security,
} from './collaborator-shared.schema.js';

const tokenBodySchema = {
  type: 'object',
  required: ['token'],
  additionalProperties: false,
  properties: { token: { type: 'string', minLength: 1, description: 'token of the /colaborar?token= link' } },
};

const answerErrorResponses = {
  400: badRequestErrorResponseSchema,
  ...authenticatedErrorResponses,
  403: { description: 'collaborator.invite.emailMismatch or collaborator.invite.emailNotVerified', ...errorResponseSchema },
  404: { description: 'collaborator.invite.notFound', ...errorResponseSchema },
  409: { description: 'collaborator.invite.notPending', ...errorResponseSchema },
  410: { description: 'collaborator.invite.expired', ...errorResponseSchema },
};

const tokenAnswerErrorResponses = {
  ...answerErrorResponses,
  403: { description: 'collaborator.invite.emailMismatch (the email need not be verified: the emailed token proves the inbox)', ...errorResponseSchema },
};

const pendingInviteSchema = {
  type: 'object',
  required: ['id', 'status', 'owner', 'permissions', 'invitedAt', 'expiresAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: collaborationStatusSchema,
    owner: ownerSchema,
    permissions: permissionsSchema,
    invitedAt: { type: 'string', format: 'date-time' },
    expiresAt: { type: 'string', format: 'date-time' },
  },
  additionalProperties: false,
};

export const listMyCollaborationsSchema = {
  tags: collaboratorTags,
  summary: 'Where the caller collaborates, and the invites waiting for an answer',
  description: 'items: ACTIVE collaborations with the owner and their plan. invites: PENDING, unexpired invites to the verified email (empty while unverified).',
  security,
  response: {
    200: {
      type: 'object',
      required: ['items', 'invites'],
      properties: {
        items: { type: 'array', items: myCollaborationSchema },
        invites: { type: 'array', items: pendingInviteSchema },
      },
      additionalProperties: false,
    },
    ...authenticatedErrorResponses,
  },
};

export const acceptByTokenSchema = {
  tags: collaboratorTags,
  summary: 'Accept the invite of a /colaborar link (the account email must be the invited one, verified or not)',
  security,
  body: tokenBodySchema,
  response: { 200: myCollaborationSchema, ...tokenAnswerErrorResponses },
};

export const declineByTokenSchema = {
  tags: collaboratorTags,
  summary: 'Decline the invite of a /colaborar link (the account email must be the invited one, verified or not)',
  security,
  body: tokenBodySchema,
  response: { 200: collaborationStatusAnswerSchema, ...tokenAnswerErrorResponses },
};

export const acceptByIdSchema = {
  tags: collaboratorTags,
  summary: 'Accept a pending invite listed in GET /my/collaborations',
  security,
  params: collaborationIdParamsSchema,
  response: { 200: myCollaborationSchema, ...answerErrorResponses },
};

export const declineByIdSchema = {
  tags: collaboratorTags,
  summary: 'Decline a pending invite listed in GET /my/collaborations',
  security,
  params: collaborationIdParamsSchema,
  response: { 200: collaborationStatusAnswerSchema, ...answerErrorResponses },
};

export const leaveCollaborationSchema = {
  tags: collaboratorTags,
  summary: 'Leave an active collaboration (LEFT)',
  security,
  params: collaborationIdParamsSchema,
  response: {
    204: { type: 'null' },
    400: badRequestErrorResponseSchema,
    ...authenticatedErrorResponses,
    404: { description: 'collaborator.notFound', ...errorResponseSchema },
  },
};
