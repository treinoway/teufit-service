import config from '../../config/index.js';
import { prisma } from '../../src/db.js';
import { resolveTrainerOwnerOrThrow } from '../../src/services/professional-owner-service.js';
import {
  importStudents,
  inviteImportedStudents,
  listImportedStudents,
  removeImportedStudent,
} from '../../src/services/imported-student-service.js';
import { authenticate, requireAdmin, requireTrainer } from '../middleware/auth.js';
import * as schema from '../schemas/imported-student-route.schema.js';

const CREATED = 201;
const NO_CONTENT = 204;

const adminTrainerOnly = [authenticate, requireTrainer(), requireAdmin()];

// Registers the imported-students routes (trainers with the admin role only).
export async function importedStudentRoutes(fastify) {
  fastify.post(
    '/trainer/imported-students',
    {
      config: { rateLimit: config.rateLimit.import.importStudents },
      preHandler: adminTrainerOnly,
      schema: schema.importStudentsSchema,
    },
    async (request, reply) => {
      const { trainerId } = await resolveTrainerOwnerOrThrow(prisma, request.user.id);
      const result = await importStudents(prisma, { trainerId, ...request.body });
      return reply.status(CREATED).send(result);
    },
  );

  fastify.get(
    '/trainer/imported-students',
    { preHandler: adminTrainerOnly, schema: schema.listImportedStudentsSchema },
    async (request) => {
      const { trainerId } = await resolveTrainerOwnerOrThrow(prisma, request.user.id);
      return listImportedStudents(prisma, { trainerId });
    },
  );

  fastify.post(
    '/trainer/imported-students/invite',
    {
      config: { rateLimit: config.rateLimit.import.inviteImported },
      preHandler: adminTrainerOnly,
      schema: schema.inviteImportedStudentsSchema,
    },
    async (request) => {
      const trainerUserId = request.user.id;
      const { trainerId } = await resolveTrainerOwnerOrThrow(prisma, trainerUserId);
      return inviteImportedStudents(prisma, { trainerId, trainerUserId, ids: request.body.ids });
    },
  );

  fastify.delete(
    '/trainer/imported-students/:id',
    { preHandler: adminTrainerOnly, schema: schema.removeImportedStudentSchema },
    async (request, reply) => {
      const { trainerId } = await resolveTrainerOwnerOrThrow(prisma, request.user.id);
      await removeImportedStudent(prisma, { trainerId, id: request.params.id });
      return reply.status(NO_CONTENT).send();
    },
  );
}
