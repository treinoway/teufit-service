import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { authenticate, requireTrainer } from '../middleware/auth.js';
import {
  inviteCollaborator,
  listCollaborators,
  removeCollaborator,
  resendCollaboratorInvite,
  updateCollaboratorPermissions,
} from '../../src/services/collaborator-service.js';
import { listCollaboratorActivity } from '../../src/services/collaborator-activity-service.js';
import * as schema from '../schemas/trainer-collaborator-route.schema.js';

const CREATED = 201;
const NO_CONTENT = 204;

// Registers the owner's routes to manage collaborators (never delegable: untagged, so acting collaborators get 403).
export async function trainerCollaboratorRoutes(fastify) {
  const preHandler = [authenticate, requireTrainer()];

  fastify.get('/trainer/collaborators', { preHandler, schema: schema.listCollaboratorsSchema }, (request) =>
    listCollaborators(prisma, { ownerUserId: request.user.id }));

  fastify.post(
    '/trainer/collaborators',
    { preHandler, schema: schema.inviteCollaboratorSchema, config: { rateLimit: config.rateLimit.trainer.inviteCollaborator } },
    async (request, reply) => {
      const { email, permissions } = request.body;
      const created = await inviteCollaborator(prisma, { ownerUserId: request.user.id, email, permissions });
      return reply.status(CREATED).send(created);
    },
  );

  fastify.patch('/trainer/collaborators/:id', { preHandler, schema: schema.updateCollaboratorSchema }, (request) =>
    updateCollaboratorPermissions(prisma, {
      ownerUserId: request.user.id,
      collaborationId: request.params.id,
      permissions: request.body.permissions,
    }));

  fastify.delete('/trainer/collaborators/:id', { preHandler, schema: schema.removeCollaboratorSchema }, async (request, reply) => {
    await removeCollaborator(prisma, { ownerUserId: request.user.id, collaborationId: request.params.id });
    return reply.status(NO_CONTENT).send();
  });

  fastify.post(
    '/trainer/collaborators/:id/resend',
    {
      preHandler,
      schema: schema.resendCollaboratorInviteSchema,
      config: { rateLimit: config.rateLimit.trainer.resendCollaboratorInvite },
    },
    (request) => resendCollaboratorInvite(prisma, { ownerUserId: request.user.id, collaborationId: request.params.id }),
  );

  fastify.get('/trainer/collaborators/:id/activity', { preHandler, schema: schema.listCollaboratorActivitySchema }, (request) =>
    listCollaboratorActivity(prisma, {
      ownerUserId: request.user.id,
      collaborationId: request.params.id,
      cursor: request.query.cursor,
      limit: request.query.limit,
      language: request.language,
    }));
}
