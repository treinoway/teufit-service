import { badRequestErrorResponseSchema, errorResponseSchema } from './error-response.schema.js';
import { collaborationStatusSchema, collaboratorTags } from './collaborator-shared.schema.js';

export const previewCollaboratorInviteSchema = {
  tags: collaboratorTags,
  summary: 'Public preview of a collaborator invite link (/colaborar?token=)',
  description:
    'No authentication. Answers who invited, the masked invited email, whether it already has an account (login vs signup) and the status. '
    + 'Rate-limited per IP.',
  querystring: {
    type: 'object',
    required: ['token'],
    properties: { token: { type: 'string', minLength: 1 } },
  },
  response: {
    200: {
      type: 'object',
      required: ['ownerName', 'emailMasked', 'accountExists', 'status'],
      properties: {
        ownerName: { type: 'string', nullable: true },
        emailMasked: { type: 'string', description: 'e.g. b***@example.com' },
        accountExists: { type: 'boolean' },
        status: collaborationStatusSchema,
      },
      additionalProperties: false,
    },
    400: badRequestErrorResponseSchema,
    404: { description: 'collaborator.invite.notFound', ...errorResponseSchema },
    410: { description: 'collaborator.invite.expired', ...errorResponseSchema },
    429: errorResponseSchema,
    500: errorResponseSchema,
  },
};
