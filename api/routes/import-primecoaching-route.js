import config from '../../config/index.js';
import { prisma } from '../../src/db.js';
import { ValidationAppError } from '../../src/errors/app-error.js';
import { resolveTrainerOwnerOrThrow } from '../../src/services/professional-owner-service.js';
import { previewPrimeCoachingImport } from '../../src/services/imported-student-service.js';
import { authenticate, requireAdmin, requireTrainer } from '../middleware/auth.js';
import { importPrimeCoachingPreviewSchema } from '../schemas/import-primecoaching-route.schema.js';

// Reads the uploaded `file` part, or throws 400 validation.failed when the request is not multipart or has no file.
async function readUploadedFile(request) {
  let filePart;
  try {
    filePart = await request.file();
  } catch {
    throw new ValidationAppError({ message: 'Request must be multipart/form-data with a file field', details: [] });
  }
  if (!filePart) {
    throw new ValidationAppError({ message: 'A file field is required', details: [] });
  }
  return filePart.toBuffer();
}

// Registers the PrimeCoaching import preview route (trainers with the admin role only).
export async function importPrimeCoachingRoutes(fastify) {
  fastify.post(
    '/trainer/import/primecoaching/preview',
    {
      config: { rateLimit: config.rateLimit.import.primecoachingPreview },
      preHandler: [authenticate, requireTrainer(), requireAdmin()],
      schema: importPrimeCoachingPreviewSchema,
    },
    async (request) => {
      const { trainerId } = await resolveTrainerOwnerOrThrow(prisma, request.user.id);
      const buffer = await readUploadedFile(request);
      return previewPrimeCoachingImport(prisma, { trainerId, buffer });
    },
  );
}
