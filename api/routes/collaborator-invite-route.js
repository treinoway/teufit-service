import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { previewCollaboratorInvite } from '../../src/services/collaborator-invite-service.js';
import * as schema from '../schemas/collaborator-invite-route.schema.js';

// Registers the public preview of a collaborator invite link (outside the authenticated block).
export async function collaboratorInviteRoutes(fastify) {
  fastify.get(
    '/collaborator-invites/preview',
    { config: { rateLimit: config.rateLimit.collaboratorInvite.preview }, schema: schema.previewCollaboratorInviteSchema },
    (request) => previewCollaboratorInvite(prisma, { token: request.query.token }),
  );
}
