import * as Sentry from '@sentry/node';
import { NotFoundAppError } from '../errors/app-error.js';
import { translate } from '../i18n/index.js';
import { buildFullName } from '../helpers/collaborator-invite.js';
import {
  CollaboratorActivityKind,
  CollaboratorErrorCode,
  CollaboratorMessageCode,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
  COLLABORATOR_DENIED_STATUS,
} from '../constants/collaborator.js';

const LABEL_SEPARATOR = ' · ';
const NEWEST_FIRST = Object.freeze([{ createdAt: 'desc' }, { id: 'desc' }]);
const AREA_LABELS = 'categorical.collaboratorArea';
const VERB_LABELS = 'collaboratorActivity.verb';
const DENIED_VERB_LABELS = 'collaboratorActivity.deniedVerb';
const EVENT_LABELS = 'collaboratorActivity.event';

// Builds the 404 collaborator.notFound answered for a collaboration the caller does not own.
export function collaborationNotFoundError() {
  return new NotFoundAppError({
    error: CollaboratorErrorCode.NOT_FOUND,
    messageCode: CollaboratorMessageCode.NOT_FOUND,
    message: 'Collaborator not found.',
    details: {},
  });
}

// Reports a failed activity insert to Sentry.
function reportToSentry(error) {
  Sentry.captureException(error);
}

/**
 * Stores a membership event (invited, accepted, ...) of a collaboration; a failure is logged and reported, never propagated.
 * @param {object} prisma
 * @param {{ collaboration: { id: string, ownerTrainerId: string }, actorUserId: string, event: string }} entry
 * @param {{ reportError?: (error: Error) => void }} [dependencies]
 */
export async function recordMembershipEvent(prisma, { collaboration, actorUserId, event }, { reportError = reportToSentry } = {}) {
  try {
    await prisma.collaboratorActivity.create({
      data: {
        collaborationId: collaboration.id,
        ownerTrainerId: collaboration.ownerTrainerId,
        actorUserId,
        kind: CollaboratorActivityKind.MEMBERSHIP,
        event,
      },
    });
  } catch (error) {
    console.error(`Collaborator membership activity failed (non-critical): ${error.message}`);
    reportError(error);
  }
}

/**
 * Stores one acting write (or denied attempt) of a collaborator; the caller handles a failure.
 * @param {object} prisma
 * @param {{ collaboration: object, actorUserId: string, area: string|null, verb: string, routePattern: string|null,
 *   params: object, studentId: string|null, statusCode: number }} entry
 */
export async function recordActingWrite(prisma, { collaboration, actorUserId, area, verb, routePattern, params, studentId, statusCode }) {
  await prisma.collaboratorActivity.create({
    data: {
      collaborationId: collaboration.id,
      ownerTrainerId: collaboration.ownerTrainerId,
      actorUserId,
      kind: CollaboratorActivityKind.ACTION,
      area,
      verb,
      routePattern,
      params,
      studentId,
      statusCode,
    },
  });
}

// Clamps the requested page size to 1..max, defaulting when absent.
function clampPageSize(limit) {
  const size = Number.isFinite(limit) ? Math.floor(limit) : COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT;
  return Math.min(Math.max(size, 1), COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX);
}

// Loads the owner's collaboration, or throws 404 collaborator.notFound.
async function requireOwnedCollaboration(prisma, { ownerUserId, collaborationId }) {
  const collaboration = await prisma.trainerCollaboration.findFirst({
    where: { id: collaborationId, ownerTrainer: { userId: ownerUserId } },
    select: { id: true, ownerTrainerId: true },
  });
  if (!collaboration) throw collaborationNotFoundError();
  return collaboration;
}

// Loads the names of the owner's students named by the activity rows, keyed by id (other users stay unnamed).
async function loadStudentNames(prisma, rows, ownerTrainerId) {
  const studentIds = [...new Set(rows.map((row) => row.studentId).filter(Boolean))];
  if (studentIds.length === 0) return new Map();
  const links = await prisma.trainerStudent.findMany({
    where: { trainerId: ownerTrainerId, studentId: { in: studentIds } },
    select: { studentId: true, student: { select: { firstName: true, lastName: true } } },
  });
  return new Map(links.map((link) => [link.studentId, buildFullName(link.student) || null]));
}

// Builds the localized label of an action row: verb (or denied attempt) and area.
function actionLabel(row, language) {
  const verbs = row.statusCode === COLLABORATOR_DENIED_STATUS ? DENIED_VERB_LABELS : VERB_LABELS;
  const verb = translate(verbs, row.verb, language);
  if (!row.area) return verb;
  return `${verb}${LABEL_SEPARATOR}${translate(AREA_LABELS, row.area, language)}`;
}

// Builds the localized label of an activity row.
function labelOf(row, language) {
  if (row.kind === CollaboratorActivityKind.MEMBERSHIP) return translate(EVENT_LABELS, row.event, language);
  return actionLabel(row, language);
}

// Serializes one activity row for the owner.
function serializeActivity(row, studentNames, language) {
  return {
    id: row.id,
    kind: row.kind,
    event: row.event ?? null,
    area: row.area ?? null,
    verb: row.verb ?? null,
    statusCode: row.statusCode ?? null,
    actionLabel: labelOf(row, language),
    studentId: row.studentId ?? null,
    studentName: row.studentId ? studentNames.get(row.studentId) ?? null : null,
    createdAt: row.createdAt,
  };
}

/**
 * Lists the activity of one of the owner's collaborations, newest first, cursor-paginated.
 * @param {object} prisma
 * @param {{ ownerUserId: string, collaborationId: string, cursor?: string, limit?: number, language: string }} query
 * @returns {Promise<{ items: object[], nextCursor: string|null }>}
 */
export async function listCollaboratorActivity(prisma, { ownerUserId, collaborationId, cursor, limit, language }) {
  const { ownerTrainerId } = await requireOwnedCollaboration(prisma, { ownerUserId, collaborationId });
  const pageSize = clampPageSize(limit);
  const rows = await prisma.collaboratorActivity.findMany({
    where: { collaborationId },
    orderBy: NEWEST_FIRST,
    take: pageSize + 1,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, pageSize);
  const studentNames = await loadStudentNames(prisma, page, ownerTrainerId);
  return {
    items: page.map((row) => serializeActivity(row, studentNames, language)),
    nextCursor: rows.length > pageSize ? page[page.length - 1].id : null,
  };
}
