import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { authenticate } from '../middleware/auth.js';
import {
  acceptCollaboratorInvite,
  acceptCollaboratorInviteByToken,
  declineCollaboratorInvite,
  declineCollaboratorInviteByToken,
  leaveCollaboration,
  listMyCollaborations,
} from '../../src/services/collaborator-invite-service.js';
import * as schema from '../schemas/my-collaboration-route.schema.js';

const NO_CONTENT = 204;

// Registers the collaborator-side routes (any authenticated user): list, answer invites, leave.
export async function myCollaborationRoutes(fastify) {
  const preHandler = [authenticate];
  const answerConfig = { rateLimit: config.rateLimit.collaboratorInvite.answer };

  fastify.get('/my/collaborations', { preHandler, schema: schema.listMyCollaborationsSchema }, (request) =>
    listMyCollaborations(prisma, { userId: request.user.id }));

  fastify.post('/my/collaborations/accept', { preHandler, config: answerConfig, schema: schema.acceptByTokenSchema }, (request) =>
    acceptCollaboratorInviteByToken(prisma, { userId: request.user.id, token: request.body.token }));

  fastify.post('/my/collaborations/decline', { preHandler, config: answerConfig, schema: schema.declineByTokenSchema }, (request) =>
    declineCollaboratorInviteByToken(prisma, { userId: request.user.id, token: request.body.token }));

  fastify.post('/my/collaborations/:id/accept', { preHandler, config: answerConfig, schema: schema.acceptByIdSchema }, (request) =>
    acceptCollaboratorInvite(prisma, { userId: request.user.id, collaborationId: request.params.id }));

  fastify.post('/my/collaborations/:id/decline', { preHandler, config: answerConfig, schema: schema.declineByIdSchema }, (request) =>
    declineCollaboratorInvite(prisma, { userId: request.user.id, collaborationId: request.params.id }));

  fastify.delete('/my/collaborations/:id', { preHandler, schema: schema.leaveCollaborationSchema }, async (request, reply) => {
    await leaveCollaboration(prisma, { userId: request.user.id, collaborationId: request.params.id });
    return reply.status(NO_CONTENT).send();
  });
}
