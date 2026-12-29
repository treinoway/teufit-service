import { ForbiddenAppError } from '../errors/app-error.js';
import { isUuid, lacksAiPrerequisites } from '../helpers/collaborator-invite.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorErrorCode,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATOR_LAST_ACTIVE_THROTTLE_MS,
  COLLABORATOR_LEVEL_RANK,
  COLLABORATOR_READ_METHODS,
} from '../constants/collaborator.js';
import { allowsCollaborators, getTrainerPlan } from './platform-plan-service.js';

const OWNER_USER_SELECT = Object.freeze({ id: true, email: true, roles: true, status: true });

// Builds a 403 of the acting checks with the given error code, messageCode and details.
function actingRefusal(errorKey, message, details = {}) {
  return new ForbiddenAppError({
    error: CollaboratorErrorCode[errorKey],
    messageCode: CollaboratorMessageCode[errorKey],
    message,
    details,
  });
}

// Loads the user's ACTIVE collaboration with the owner's account, null when there is none (or the id is not a UUID).
async function findActiveCollaboration(prisma, { userId, collaborationId }) {
  if (!isUuid(collaborationId)) return null;
  return prisma.trainerCollaboration.findFirst({
    where: { id: collaborationId, collaboratorUserId: userId, status: CollaborationStatus.ACTIVE },
    select: {
      id: true,
      ownerTrainerId: true,
      permissions: true,
      lastActiveAt: true,
      ownerTrainer: { select: { user: { select: OWNER_USER_SELECT } } },
    },
  });
}

/**
 * Resolves who a collaborator acts for: the active collaboration of the user and the owner's account. Order: membership (403 collaborator.accessDenied), then the owner's plan (403 collaborator.ownerPlanInactive).
 * @param {object} prisma
 * @param {{ userId: string, collaborationId: string }} query
 * @returns {Promise<{ collaboration: object, owner: { id: string, email: string|null, roles: string[], status: string } }>}
 */
export async function resolveActingContext(prisma, { userId, collaborationId }) {
  const collaboration = await findActiveCollaboration(prisma, { userId, collaborationId });
  const owner = collaboration?.ownerTrainer?.user;
  if (!owner) throw actingRefusal('ACCESS_DENIED', 'You no longer have access to this account.');

  const { limits } = await getTrainerPlan(prisma, collaboration.ownerTrainerId);
  if (!allowsCollaborators(limits)) {
    throw actingRefusal('OWNER_PLAN_INACTIVE', "The owner's plan no longer allows collaborators.");
  }
  const row = { id: collaboration.id, ownerTrainerId: collaboration.ownerTrainerId, permissions: collaboration.permissions, lastActiveAt: collaboration.lastActiveAt };
  return { collaboration: row, owner: { id: owner.id, email: owner.email ?? null, roles: owner.roles ?? [], status: owner.status } };
}

/**
 * Level a request needs: the route's override (`collaboratorLevel`), else view for reads and edit for writes.
 * @param {{ collaboratorLevel?: string }} routeConfig
 * @param {string} method
 * @returns {string}
 */
export function requiredCollaboratorLevel(routeConfig, method) {
  if (routeConfig?.collaboratorLevel) return routeConfig.collaboratorLevel;
  return COLLABORATOR_READ_METHODS.includes(method) ? CollaboratorLevel.VIEW : CollaboratorLevel.EDIT;
}

// Whether the permissions grant at least `level` on `area`.
function grants(permissions, area, level) {
  const granted = permissions?.[area] ?? CollaboratorLevel.NONE;
  return (COLLABORATOR_LEVEL_RANK[granted] ?? 0) >= COLLABORATOR_LEVEL_RANK[level];
}

// Refuses an ai route when the stored ai: edit lacks its prerequisites (students and library on edit, anamneses at least view; legacy or raced data), requiring edit.
function assertAiPrerequisites(permissions, area) {
  if (area !== CollaboratorArea.AI || !lacksAiPrerequisites(permissions)) return;
  throw actingRefusal('PERMISSION_DENIED', 'You are not allowed to do this in this account.', { area, required: CollaboratorLevel.EDIT });
}

/**
 * Throws unless the collaborator's permissions allow this route and method. Untagged routes: 403 collaborator.routeNotAllowed; insufficient level: 403 collaborator.permissionDenied { area, required }. `alsoAllowedBy` entries ({ area, level }) let a route through when any of them is granted. An ai route also needs students and library on edit and anamneses at least on view (iArnold rule).
 * @param {object} permissions - area -> level
 * @param {{ collaboratorArea?: string, collaboratorLevel?: string, alsoAllowedBy?: object[] }} routeConfig
 * @param {string} method
 */
export function assertRouteAllowed(permissions, routeConfig, method) {
  const area = routeConfig?.collaboratorArea;
  if (!area) throw actingRefusal('ROUTE_NOT_ALLOWED', 'This action is not available to collaborators.');

  const required = requiredCollaboratorLevel(routeConfig, method);
  if (grants(permissions, area, required)) {
    assertAiPrerequisites(permissions, area);
    return;
  }
  const alsoAllowed = (routeConfig.alsoAllowedBy ?? []).some((entry) => grants(permissions, entry.area, entry.level));
  if (alsoAllowed) return;
  throw actingRefusal('PERMISSION_DENIED', 'You are not allowed to do this in this account.', { area, required });
}

/**
 * Touches lastActiveAt of the collaboration at most once per throttle window (5 min).
 * @param {object} prisma
 * @param {{ id: string, lastActiveAt: Date|null }} collaboration
 * @param {Date} [now]
 */
export async function touchCollaborationLastActive(prisma, collaboration, now = new Date()) {
  const threshold = new Date(now.getTime() - COLLABORATOR_LAST_ACTIVE_THROTTLE_MS);
  if (collaboration.lastActiveAt && collaboration.lastActiveAt > threshold) return;
  await prisma.trainerCollaboration.updateMany({
    where: { id: collaboration.id, OR: [{ lastActiveAt: null }, { lastActiveAt: { lte: threshold } }] },
    data: { lastActiveAt: now },
  });
}
