import { Roles } from '../../src/constants/roles.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { prisma } from '../../src/db.js';
import { AppError, NotFoundAppError } from '../../src/errors/app-error.js';
import {
  aiUsagePeriodFilter,
  buildTrainerPlanBillingFields,
  getPlanCatalog,
  getTrainerPlan,
  listPlatformPayments,
  setActiveStudents,
} from '../../src/services/platform-plan-service.js';
import { isBillingEnabledForUser } from '../../src/helpers/platform-billing.js';
import {
  createCheckout,
  cancelAtPeriodEnd,
  changeTier,
} from '../../src/services/asaas-subscription-service.js';
import { previewBillingTierChange } from '../../src/services/platform-checkout-service.js';
import {
  getPlatformPlanSchema,
  checkoutSchema,
  cancelPlanSchema,
  changePlanSchema,
  previewPlanChangeSchema,
  getPlanCatalogSchema,
  listPlanPaymentsSchema,
  setActiveStudentsSchema,
} from '../schemas/platform-plan-route.schema.js';
import config from '../../config/index.js';

// Whether the request declares no body at all (explicit zero length, or no length and no chunked encoding).
function hasNoBody(headers) {
  const contentLength = headers['content-length'];
  if (contentLength !== undefined) return contentLength === '0';
  return headers['transfer-encoding'] === undefined;
}

// Drops a JSON content-type sent without a body so the bodiless cancel call is not rejected by the JSON parser.
async function ignoreEmptyJsonContentType(request) {
  // deviation: locked e2e sends content-type json with empty body
  if (hasNoBody(request.headers)) delete request.headers['content-type'];
}

// Answers 404 for the billing-only routes while platform billing is off for the caller (roles read from the database), as if they did not exist yet.
async function requireBillingEnabled(request) {
  if (!(await isBillingEnabledForUser(prisma, request.user.id))) {
    throw new NotFoundAppError({ message: 'Platform billing is not available.' });
  }
}

export async function platformPlanRoutes(fastify) {
  const trainerOnly = [authenticate, requireRole(Roles.TRAINER)];
  const billingOnly = [...trainerOnly, requireBillingEnabled];

  // ─── GET /trainer/platform-plan ─────────────────────────────────────────────

  fastify.get(
    '/trainer/platform-plan',
    {
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: getPlatformPlanSchema,
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      const { tier, status, limits, subscription } = await getTrainerPlan(prisma, trainer.id);

      const [activeStudentCount, blockedStudentCount, aiUsageByStudent] = await Promise.all([
        prisma.trainerStudent.count({ where: { trainerId: trainer.id, activeOnPlan: true } }),
        prisma.trainerStudent.count({ where: { trainerId: trainer.id, activeOnPlan: false } }),
        prisma.aiUsageEvent.groupBy({
          by: ['studentId'],
          where: { trainerId: trainer.id, ...aiUsagePeriodFilter(status) },
          _count: { _all: true },
        }),
      ]);

      const totalAiActions = aiUsageByStudent.reduce((sum, row) => sum + row._count._all, 0);
      const billingFields = await buildTrainerPlanBillingFields(prisma, subscription, trainer.id);

      return reply.send({
        tier,
        status,
        currentPeriodStart: subscription?.currentPeriodStart ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
        ...billingFields,
        limits: {
          studentCap: limits.studentCap === Infinity ? null : limits.studentCap,
          aiActionsPerStudent: limits.aiActionsPerStudent === Infinity ? null : limits.aiActionsPerStudent,
          aiActionsTrainerCap: limits.aiActionsTrainerCap === Infinity ? null : limits.aiActionsTrainerCap,
          branding: limits.branding,
          championships: limits.championships,
        },
        usage: {
          aiActions: {
            total: totalAiActions,
            cap: limits.aiActionsTrainerCap === Infinity ? null : limits.aiActionsTrainerCap,
            byStudent: aiUsageByStudent.map((row) => ({
              studentId: row.studentId,
              actions: row._count._all,
              cap: limits.aiActionsPerStudent === Infinity ? null : limits.aiActionsPerStudent,
            })),
          },
          students: {
            active: activeStudentCount,
            blocked: blockedStudentCount,
            cap: limits.studentCap === Infinity ? null : limits.studentCap,
          },
        },
      });
    },
  );

  // ─── POST /trainer/platform-plan/checkout ───────────────────────────────────

  fastify.post(
    '/trainer/platform-plan/checkout',
    {
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: checkoutSchema,
      config: { rateLimit: config.rateLimit.platformPlan.checkout },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      const { tier, billingType, billingCycle, cpfCnpj } = request.body;

      const result = await createCheckout(
        prisma,
        config.asaas,
        fetch,
        { trainerId: trainer.id, tier, billingType, billingCycle, cpfCnpj },
      );

      return reply.send(result);
    },
  );

  // ─── POST /trainer/platform-plan/cancel ─────────────────────────────────────

  fastify.post(
    '/trainer/platform-plan/cancel',
    {
      onRequest: ignoreEmptyJsonContentType,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: cancelPlanSchema,
      config: { rateLimit: config.rateLimit.platformPlan.cancel },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);

      const result = await cancelAtPeriodEnd(prisma, config.asaas, fetch, trainer.id, request.log);

      return reply.send(result);
    },
  );

  // ─── POST /trainer/platform-plan/change ─────────────────────────────────────

  fastify.post(
    '/trainer/platform-plan/change',
    {
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: changePlanSchema,
      config: { rateLimit: config.rateLimit.platformPlan.change },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      const { tier } = request.body;

      const result = await changeTier(prisma, config.asaas, fetch, trainer.id, tier);

      return reply.send(result);
    },
  );

  fastify.get(
    '/trainer/platform-plan/change/preview',
    { preHandler: billingOnly, schema: previewPlanChangeSchema },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await previewBillingTierChange(prisma, trainer.id, request.query.tier));
    },
  );

  fastify.get(
    '/trainer/platform-plan/catalog',
    { preHandler: billingOnly, schema: getPlanCatalogSchema },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await getPlanCatalog(prisma, trainer.id));
    },
  );

  fastify.get(
    '/trainer/platform-plan/payments',
    { preHandler: billingOnly, schema: listPlanPaymentsSchema },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await listPlatformPayments(prisma, trainer.id));
    },
  );

  fastify.put(
    '/trainer/platform-plan/active-students',
    {
      preHandler: billingOnly,
      schema: setActiveStudentsSchema,
      config: { rateLimit: config.rateLimit.platformPlan.activeStudents },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await setActiveStudents(prisma, trainer.id, request.body.studentIds));
    },
  );
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

async function resolveTrainer(prismaClient, userId) {
  const trainer = await prismaClient.trainer.findUnique({
    where: { userId },
    select: { id: true },
  });

  if (!trainer) {
    throw new AppError({
      httpStatus: 404,
      error: 'TRAINER_NOT_FOUND',
      messageCode: 'trainer.notFound',
      message: 'Trainer profile not found.',
    });
  }

  return trainer;
}
