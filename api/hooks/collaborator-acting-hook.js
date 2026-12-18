import * as Sentry from '@sentry/node';
import { COLLABORATION_HEADER, COLLABORATOR_VERB_BY_METHOD, CollaboratorLevel } from '../../src/constants/collaborator.js';
import { isUuid } from '../../src/helpers/collaborator-invite.js';
import {
  assertRouteAllowed,
  requiredCollaboratorLevel,
  resolveActingContext,
  touchCollaborationLastActive,
} from '../../src/services/collaborator-access-service.js';
import { recordActingWrite } from '../../src/services/collaborator-activity-service.js';

const SUCCESS_MIN = 200;
const SUCCESS_MAX = 299;

// Id of the authenticated user: `id` once normalized by the route middleware, `sub` straight from the JWT hook.
function authenticatedUserId(user) {
  return user?.id ?? user?.sub ?? null;
}

// Route config of the request ({} when the route has none).
function routeConfigOf(request) {
  return request.routeOptions?.config ?? {};
}

// Touches lastActiveAt without ever failing the request.
async function touchLastActiveSafely(prisma, request, collaboration) {
  try {
    await touchCollaborationLastActive(prisma, collaboration);
  } catch (error) {
    request.log.warn({ err: error, collaborationId: collaboration.id }, 'collaborator lastActiveAt not updated');
  }
}

// Resolves the acting context, makes request.user the owner and checks the route against the permissions; throws on refusal.
async function enterOwnerAccount(prisma, request, collaborationId) {
  const { collaboration, owner } = await resolveActingContext(prisma, { userId: request.actor.id, collaborationId });
  request.collaboration = collaboration;
  request.user = owner;
  assertRouteAllowed(collaboration.permissions, routeConfigOf(request), request.method);
}

/**
 * Builds the onRequest hook (after authentication) that lets a collaborator act inside an owner's account. Without the x-teufit-collaboration header nothing changes. With it: membership, owner plan, route tag and level are checked in that order (403 otherwise), `request.actor` keeps the real person and `request.user` becomes the owner; lastActiveAt is touched only once every check passed. A refused request first goes through `rateLimit` (the global limiter, keyed by the actor), because the route-level limiter never runs after this hook throws: past the limit it answers 429 instead of 403.
 * @param {{ prisma: object, rateLimit?: ((request: object, reply: object) => Promise<void>)|null }} dependencies
 * @returns {import('fastify').onRequestAsyncHookHandler}
 */
export function createCollaboratorActingHook({ prisma, rateLimit = null }) {
  return async function collaboratorActingHook(request, reply) {
    const collaborationId = request.headers[COLLABORATION_HEADER];
    if (collaborationId === undefined || reply.sent) return;
    const userId = authenticatedUserId(request.user);
    if (!userId) return;

    request.actor = { id: userId, email: request.user.email ?? null };
    try {
      await enterOwnerAccount(prisma, request, collaborationId);
    } catch (error) {
      if (rateLimit) await rateLimit(request, reply);
      request.collaboratorDenied = Boolean(request.collaboration);
      throw error;
    }
    await touchLastActiveSafely(prisma, request, request.collaboration);
  };
}

// Verb logged for an acting write: the route's override (`collaboratorVerb`, e.g. a batch delete sent as POST), else the method's.
function actingVerbOf(request) {
  return routeConfigOf(request).collaboratorVerb ?? COLLABORATOR_VERB_BY_METHOD[request.method] ?? null;
}

// Whether the request writes: a write method on a route that does not lower its level to view (a read sent as POST).
function isActingWrite(request) {
  if (!actingVerbOf(request)) return false;
  return requiredCollaboratorLevel(routeConfigOf(request), request.method) !== CollaboratorLevel.VIEW;
}

// Whether the acting write must be logged: a success (2xx) or a collaborator denial.
function shouldRecordWrite(request, reply) {
  if (!isActingWrite(request)) return false;
  if (request.collaboratorDenied) return true;
  return reply.statusCode >= SUCCESS_MIN && reply.statusCode <= SUCCESS_MAX;
}

// Builds the activity row of an acting write from the request and its response.
function actingWriteOf(request, reply) {
  const params = request.params ?? {};
  return {
    collaboration: request.collaboration,
    actorUserId: request.actor.id,
    area: routeConfigOf(request).collaboratorArea ?? null,
    verb: actingVerbOf(request),
    routePattern: request.routeOptions?.url ?? null,
    params,
    studentId: isUuid(params.studentId) ? params.studentId : null,
    statusCode: reply.statusCode,
  };
}

/**
 * Builds the onResponse hook that logs the acting writes of collaborators (successes and denials; reads are not logged). Logging never fails the request: an insert error is logged and reported.
 * @param {{ prisma: object, reportError?: (error: Error) => void }} dependencies
 * @returns {import('fastify').onResponseAsyncHookHandler}
 */
export function createCollaboratorActivityHook({ prisma, reportError = (error) => Sentry.captureException(error) }) {
  return async function collaboratorActivityHook(request, reply) {
    if (!request.collaboration || !request.actor || !shouldRecordWrite(request, reply)) return;
    try {
      await recordActingWrite(prisma, actingWriteOf(request, reply));
    } catch (error) {
      request.log.error({ err: error, collaborationId: request.collaboration.id }, 'collaborator activity not stored');
      reportError(error);
    }
  };
}
