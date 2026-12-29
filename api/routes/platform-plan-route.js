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
import { createBillingCheckout } from '../../src/services/platform-checkout-service.js';
import { changeBillingTier, previewBillingTierChange } from '../../src/services/platform-tier-change-service.js';
import { getPendingUpgradePayment } from '../../src/services/platform-pending-upgrade-service.js';
import { cancelPlan, createPortalSession } from '../../src/services/platform-subscription-service.js';
import { reactivatePlan } from '../../src/services/platform-reactivate-service.js';
import {
  getPlatformPlanSchema,
  checkoutSchema,
  cancelPlanSchema,
  reactivatePlanSchema,
  changePlanSchema,
  previewPlanChangeSchema,
  getPlanCatalogSchema,
  listPlanPaymentsSchema,
  setActiveStudentsSchema,
  portalSchema,
} from '../schemas/platform-plan-route.schema.js';
import config from '../../config/index.js';

// Whether the request declares no body at all (explicit zero length, or no length and no chunked encoding).
function hasNoBody(headers) {
  const contentLength = headers['content-length'];
  if (contentLength !== undefined) return contentLength === '0';
  return headers['transfer-encoding'] === undefined;
}

// Drops a JSON content-type sent without a body so a bodiless call (cancel, reactivate, portal) is not rejected by the JSON parser.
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

// Answers 404 for the routes that call Stripe while no Stripe key is configured, as with billing off.
async function requireStripeClient(request) {
  if (!request.server.stripe) throw new NotFoundAppError({ message: 'Platform billing is not available.' });
}

export async function platformPlanRoutes(fastify) {
  const trainerOnly = [authenticate, requireRole(Roles.TRAINER)];
  const billingOnly = [...trainerOnly, requireBillingEnabled];
  const stripeBillingOnly = [...billingOnly, requireStripeClient];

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
      const [billingFields, pendingUpgradePayment] = await Promise.all([
        buildTrainerPlanBillingFields(prisma, subscription, trainer.id),
        getPendingUpgradePayment(fastify.stripe, subscription, request.log),
      ]);

      return reply.send({
        tier,
        status,
        currentPeriodStart: subscription?.currentPeriodStart ?? null,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        cancelAtPeriodEnd: subscription?.cancelAtPeriodEnd ?? false,
        ...billingFields,
        pendingUpgradePayment,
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
      preHandler: stripeBillingOnly,
      schema: checkoutSchema,
      config: { rateLimit: config.rateLimit.platformPlan.checkout },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      const { tier, billingCycle } = request.body;

      const result = await createBillingCheckout(prisma, fastify.stripe, { trainerId: trainer.id, tier, billingCycle });

      return reply.send(result);
    },
  );

  // ─── POST /trainer/platform-plan/cancel ─────────────────────────────────────

  fastify.post(
    '/trainer/platform-plan/cancel',
    {
      onRequest: ignoreEmptyJsonContentType,
      preHandler: stripeBillingOnly,
      schema: cancelPlanSchema,
      config: { rateLimit: config.rateLimit.platformPlan.cancel },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);

      const result = await cancelPlan(prisma, fastify.stripe, trainer.id, request.log);

      return reply.send(result);
    },
  );

  fastify.post(
    '/trainer/platform-plan/reactivate',
    {
      onRequest: ignoreEmptyJsonContentType,
      preHandler: stripeBillingOnly,
      schema: reactivatePlanSchema,
      config: { rateLimit: config.rateLimit.platformPlan.reactivate },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await reactivatePlan(prisma, fastify.stripe, trainer.id, request.log));
    },
  );

  fastify.post(
    '/trainer/platform-plan/portal',
    {
      onRequest: ignoreEmptyJsonContentType,
      preHandler: stripeBillingOnly,
      schema: portalSchema,
      config: { rateLimit: config.rateLimit.platformPlan.portal },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await createPortalSession(prisma, fastify.stripe, trainer.id));
    },
  );

  // ─── POST /trainer/platform-plan/change ─────────────────────────────────────

  fastify.post(
    '/trainer/platform-plan/change',
    {
      preHandler: stripeBillingOnly,
      schema: changePlanSchema,
      config: { rateLimit: config.rateLimit.platformPlan.change },
    },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      const { tier } = request.body;

      const result = await changeBillingTier(prisma, fastify.stripe, trainer.id, tier, request.log);

      return reply.send(result);
    },
  );

  fastify.get(
    '/trainer/platform-plan/change/preview',
    { preHandler: stripeBillingOnly, schema: previewPlanChangeSchema },
    async (request, reply) => {
      const trainer = await resolveTrainer(prisma, request.user.id);
      return reply.send(await previewBillingTierChange(prisma, fastify.stripe, trainer.id, request.query.tier));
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
