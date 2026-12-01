import { authenticate } from '../middleware/auth.js';
import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import * as service from '../../src/services/app-banner-service.js';
import * as schema from '../schemas/app-banner-route.schema.js';

// Registers the dashboard banner routes for any logged user.
export async function bannerRoutes(fastify) {
  fastify.get(
    '/banners',
    { preHandler: [authenticate], schema: schema.listBannersSchema },
    async (request, reply) => {
      const banners = await service.listBannersForUser(prisma, s3BucketHandler, request.user);
      return reply.send(banners);
    },
  );

  fastify.post(
    '/banners/:bannerId/dismiss',
    { preHandler: [authenticate], schema: schema.dismissBannerSchema },
    async (request, reply) => {
      await service.dismissBanner(prisma, request.params.bannerId, request.user.id);
      return reply.status(204).send();
    },
  );
}
