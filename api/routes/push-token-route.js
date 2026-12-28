/**
 * Push Token Routes
 *
 * POST   /me/push-tokens - register the FCM token of the device (on login, GAM-34)
 * DELETE /me/push-tokens - remove the FCM token of the device (on logout, GAM-35)
 *
 * Auth: authenticate; every call is scoped to the authenticated user
 */

import { authenticate } from '../middleware/auth.js';
import { prisma } from '../../src/db.js';
import { registerToken, removeToken } from '../../src/services/push-token-service.js';
import { deletePushTokenSchema, postPushTokenSchema } from '../schemas/push-token-route.schema.js';

// Registers the device push token routes
export async function pushTokenRoutes(fastify) {
  fastify.post(
    '/me/push-tokens',
    { preHandler: [authenticate], schema: postPushTokenSchema },
    async (request, reply) => {
      await registerToken(prisma, request.user.id, request.body);
      return reply.status(204).send();
    },
  );

  fastify.delete(
    '/me/push-tokens',
    { preHandler: [authenticate], schema: deletePushTokenSchema },
    async (request, reply) => {
      await removeToken(prisma, request.user.id, request.body.token);
      return reply.status(204).send();
    },
  );
}
