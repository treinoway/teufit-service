import { authenticate, requireAdmin } from '../middleware/auth.js';
import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import * as service from '../../src/services/app-banner-service.js';
import * as schema from '../schemas/app-banner-route.schema.js';

const adminOnly = [authenticate, requireAdmin()];

// Registers the admin-only dashboard banner management routes.
export async function adminBannerRoutes(fastify) {
  fastify.post(
    '/admin/banners/upload-url',
    { preHandler: adminOnly, schema: schema.createBannerUploadUrlSchema },
    async (request, reply) => {
      const upload = await service.createBannerUploadUrl(s3BucketHandler, request.body);
      return reply.send(upload);
    },
  );

  fastify.patch(
    '/admin/banners/reorder',
    { preHandler: adminOnly, schema: schema.reorderBannersSchema },
    async (request, reply) => {
      const items = await service.reorderBanners(prisma, s3BucketHandler, request.body.ids);
      return reply.send({ items });
    },
  );

  fastify.get(
    '/admin/banners',
    { preHandler: adminOnly, schema: schema.listBannersAdminSchema },
    async (request, reply) => {
      const items = await service.listBannersForAdmin(prisma, s3BucketHandler);
      return reply.send({ items });
    },
  );

  fastify.post(
    '/admin/banners',
    { preHandler: adminOnly, schema: schema.createBannerSchema },
    async (request, reply) => {
      const banner = await service.createBanner(prisma, s3BucketHandler, request.body, request.user.id);
      return reply.status(201).send(banner);
    },
  );

  fastify.put(
    '/admin/banners/:bannerId',
    { preHandler: adminOnly, schema: schema.updateBannerSchema },
    async (request, reply) => {
      const banner = await service.updateBanner(prisma, s3BucketHandler, request.params.bannerId, request.body);
      return reply.send(banner);
    },
  );

  fastify.delete(
    '/admin/banners/:bannerId',
    { preHandler: adminOnly, schema: schema.deleteBannerSchema },
    async (request, reply) => {
      await service.deleteBanner(prisma, request.params.bannerId);
      return reply.status(204).send();
    },
  );
}
