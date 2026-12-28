import config from '../../config/index.js';
import emailHandler from '../config/email-handler.js';
import { AppError, ConflictAppError, ValidationAppError } from '../errors/app-error.js';
import {
  buildFullName,
  generateCollaboratorInviteToken,
  hashCollaboratorInviteToken,
  lacksAiPrerequisites,
  normalizeCollaboratorEmail,
  withAllAreas,
} from '../helpers/collaborator-invite.js';
import {
  CollaborationStatus,
  CollaboratorActivityEvent,
  CollaboratorArea,
  CollaboratorErrorCode,
  CollaboratorMessageCode,
  COLLABORATION_LIVE_STATUSES,
  COLLABORATION_OWNER_LISTED_STATUSES,
  COLLABORATOR_AI_LEVELS,
  COLLABORATOR_AI_PREREQUISITES,
  COLLABORATOR_CAP,
  COLLABORATOR_INVITE_DAILY_MAX,
  COLLABORATOR_INVITE_DAILY_WINDOW_MS,
  COLLABORATOR_INVITE_LOCK_PREFIX,
  COLLABORATOR_INVITE_MAX_SENDS,
  COLLABORATOR_INVITE_RESEND_COOLDOWN_MS,
  COLLABORATOR_INVITE_TTL_MS,
  COLLABORATOR_INVITE_WEB_PATH,
  collaboratorAreaValues,
  collaboratorLevelValues,
} from '../constants/collaborator.js';
import { assertCanUseCollaborators, collaboratorPlanRequiredError } from './platform-plan-service.js';
import { collaborationNotFoundError, recordMembershipEvent } from './collaborator-activity-service.js';

const UNIQUE_VIOLATION_CODE = 'P2002';
const MS_PER_SECOND = 1000;
const ENUM_KEYWORD = 'enum';
const ADDITIONAL_PROPERTIES_KEYWORD = 'additionalProperties';
const DEPENDENT_REQUIRED_KEYWORD = 'dependentRequired';
const AI_FIELD = `permissions.${CollaboratorArea.AI}`;

const COLLABORATOR_USER_SELECT = Object.freeze({ id: true, email: true, firstName: true, lastName: true, avatarUrl: true });
const COLLABORATION_INCLUDE = Object.freeze({ collaboratorUser: { select: COLLABORATOR_USER_SELECT } });

// Removing a collaboration: a pending or expired invite is revoked, an active collaborator removed.
const REMOVAL_BY_STATUS = Object.freeze({
  [CollaborationStatus.PENDING]: { status: CollaborationStatus.REVOKED, event: CollaboratorActivityEvent.REVOKED },
  [CollaborationStatus.EXPIRED]: { status: CollaborationStatus.REVOKED, event: CollaboratorActivityEvent.REVOKED },
  [CollaborationStatus.ACTIVE]: { status: CollaborationStatus.REMOVED, event: CollaboratorActivityEvent.REMOVED },
});

// Builds one entry of the details array of a 400 validation.failed.
function validationDetail(field, keyword, message) {
  return { field, validations: [keyword], messageCode: `validation.${field}.${keyword}`, message };
}

// Lists the problems of a permissions map: unknown areas, unknown levels and a level the ai area does not have.
function permissionProblems(permissions) {
  return Object.entries(permissions).flatMap(([area, level]) => {
    const field = `permissions.${area}`;
    if (!collaboratorAreaValues.includes(area)) return [validationDetail(field, ADDITIONAL_PROPERTIES_KEYWORD, `Unknown area ${area}`)];
    const allowed = area === CollaboratorArea.AI ? COLLABORATOR_AI_LEVELS : collaboratorLevelValues;
    if (!allowed.includes(level)) return [validationDetail(field, ENUM_KEYWORD, `Level must be one of: ${allowed.join(', ')}`)];
    return [];
  });
}

// Throws 400 validation.failed (field permissions.ai) when ai is on edit without students and library on edit and anamneses at least on view.
function assertAiPrerequisites(permissions) {
  if (!lacksAiPrerequisites(permissions)) return;
  const required = Object.entries(COLLABORATOR_AI_PREREQUISITES).map(([area, minimum]) => `${area} on ${minimum}`).join(', ');
  throw new ValidationAppError({
    details: [validationDetail(AI_FIELD, DEPENDENT_REQUIRED_KEYWORD, `ai: edit requires at least ${required}`)],
  });
}

/**
 * Validates a permissions map and fills the missing areas with `none`; throws 400 validation.failed otherwise (also when ai is on edit without students and library on edit and anamneses at least on view).
 * @param {object} permissions - area -> level
 * @returns {object} full map of every area
 */
export function normalizePermissions(permissions) {
  const given = permissions && typeof permissions === 'object' && !Array.isArray(permissions) ? permissions : null;
  if (!given) throw new ValidationAppError({ details: [validationDetail('permissions', 'type', 'permissions must be an object')] });
  const problems = permissionProblems(given);
  if (problems.length > 0) throw new ValidationAppError({ details: problems });
  const fullPermissions = withAllAreas(given);
  assertAiPrerequisites(fullPermissions);
  return fullPermissions;
}

// Status as the owner sees it: a pending invite past its expiry reads as EXPIRED (no write on read).
function effectiveStatus(collaboration, now) {
  if (collaboration.status === CollaborationStatus.PENDING && collaboration.expiresAt < now) return CollaborationStatus.EXPIRED;
  return collaboration.status;
}

// Serializes the collaborator account of an accepted collaboration, null before acceptance.
function serializeCollaborator(user) {
  if (!user) return null;
  return { id: user.id, name: buildFullName(user) || null, email: user.email ?? null, avatarUrl: user.avatarUrl ?? null };
}

/**
 * Serializes a collaboration for its owner.
 * @param {object} collaboration - TrainerCollaboration row, with `collaboratorUser` when loaded
 * @returns {object}
 */
export function serializeCollaboration(collaboration, now = new Date()) {
  return {
    id: collaboration.id,
    email: collaboration.email,
    status: effectiveStatus(collaboration, now),
    permissions: withAllAreas(collaboration.permissions),
    collaborator: serializeCollaborator(collaboration.collaboratorUser),
    invitedAt: collaboration.invitedAt,
    expiresAt: collaboration.expiresAt,
    acceptedAt: collaboration.acceptedAt ?? null,
    lastActiveAt: collaboration.lastActiveAt ?? null,
    lastSentAt: collaboration.lastSentAt,
    sendCount: collaboration.sendCount,
  };
}

// Loads the owner's trainer row with the user fields the invite needs; null without a trainer profile.
function findOwnerTrainer(prisma, ownerUserId) {
  return prisma.trainer.findUnique({
    where: { userId: ownerUserId },
    select: { id: true, user: { select: { id: true, email: true, firstName: true, lastName: true } } },
  });
}

// Loads the owner who may invite: a trainer whose plan allows collaborators, else 403 collaborator.planRequired.
async function requireInvitingOwner(prisma, ownerUserId) {
  const owner = await findOwnerTrainer(prisma, ownerUserId);
  if (!owner) throw collaboratorPlanRequiredError();
  await assertCanUseCollaborators(prisma, owner.id);
  return owner;
}

// Loads one collaboration of the owner (by the owner's user), else 404 collaborator.notFound.
async function requireOwnedCollaboration(prisma, { ownerUserId, collaborationId }) {
  const collaboration = await prisma.trainerCollaboration.findFirst({
    where: { id: collaborationId, ownerTrainer: { userId: ownerUserId } },
    include: COLLABORATION_INCLUDE,
  });
  if (!collaboration) throw collaborationNotFoundError();
  return collaboration;
}

// Throws 422 collaborator.invite.selfInvite when the owner invites their own email.
function assertNotSelfInvite(owner, email) {
  if (normalizeCollaboratorEmail(owner.user?.email) !== email) return;
  throw new AppError({
    httpStatus: 422,
    error: CollaboratorErrorCode.INVITE_SELF_INVITE,
    messageCode: CollaboratorMessageCode.INVITE_SELF_INVITE,
    message: 'You cannot invite yourself.',
    details: {},
  });
}

// Builds the 409 collaborator.invite.alreadyExists.
function alreadyExistsError() {
  return new ConflictAppError({
    error: CollaboratorErrorCode.INVITE_ALREADY_EXISTS,
    messageCode: CollaboratorMessageCode.INVITE_ALREADY_EXISTS,
    message: 'This email already has a pending invite or collaborates with you.',
    details: {},
  });
}

// Marks the owner's pending invites past their TTL as EXPIRED, so they free their seat and their email.
async function expireStalePendingInvites(prisma, ownerTrainerId, now) {
  await prisma.trainerCollaboration.updateMany({
    where: { ownerTrainerId, status: CollaborationStatus.PENDING, expiresAt: { lt: now } },
    data: { status: CollaborationStatus.EXPIRED },
  });
}

// Throws 409 collaborator.invite.alreadyExists when the email is already pending or active for the owner.
async function assertEmailNotLive(prisma, ownerTrainerId, email) {
  const live = await prisma.trainerCollaboration.count({
    where: { ownerTrainerId, email, status: { in: COLLABORATION_LIVE_STATUSES } },
  });
  if (live > 0) throw alreadyExistsError();
}

// Throws 409 collaborator.limitReached once the owner holds the cap of pending + active collaborations.
async function assertSeatAvailable(prisma, ownerTrainerId) {
  const seats = await prisma.trainerCollaboration.count({
    where: { ownerTrainerId, status: { in: COLLABORATION_LIVE_STATUSES } },
  });
  if (seats < COLLABORATOR_CAP) return;
  throw new ConflictAppError({
    error: CollaboratorErrorCode.LIMIT_REACHED,
    messageCode: CollaboratorMessageCode.LIMIT_REACHED,
    message: 'You reached the collaborator limit of your plan.',
    details: { cap: COLLABORATOR_CAP },
  });
}

// Throws 429 collaborator.invite.dailyLimit once the owner created the daily maximum of invites in the last 24 h.
async function assertDailyInvitesNotReached(prisma, ownerTrainerId, now) {
  const invitedToday = await prisma.trainerCollaboration.count({
    where: { ownerTrainerId, invitedAt: { gte: new Date(now.getTime() - COLLABORATOR_INVITE_DAILY_WINDOW_MS) } },
  });
  if (invitedToday < COLLABORATOR_INVITE_DAILY_MAX) return;
  throw new AppError({
    httpStatus: 429,
    error: CollaboratorErrorCode.INVITE_DAILY_LIMIT,
    messageCode: CollaboratorMessageCode.INVITE_DAILY_LIMIT,
    message: 'Daily invite limit reached. Try again later.',
    details: {},
  });
}

// Creates the PENDING collaboration; a race on the live-email partial unique index answers 409 alreadyExists.
async function createPendingCollaboration(prisma, { ownerTrainerId, email, permissions, tokenHash, now }) {
  try {
    return await prisma.trainerCollaboration.create({
      data: {
        ownerTrainerId,
        email,
        permissions,
        tokenHash,
        status: CollaborationStatus.PENDING,
        sendCount: 1,
        invitedAt: now,
        lastSentAt: now,
        expiresAt: new Date(now.getTime() + COLLABORATOR_INVITE_TTL_MS),
      },
    });
  } catch (error) {
    if (error?.code === UNIQUE_VIOLATION_CODE) throw alreadyExistsError();
    throw error;
  }
}

// Builds the link of the web page that answers an invite.
function buildInviteUrl(token) {
  return `${config.web.baseUrl}${COLLABORATOR_INVITE_WEB_PATH}?token=${encodeURIComponent(token)}`;
}

// Sends the invite email and reports whether it was delivered; never throws (Resend answers `{ error }`).
async function deliverInviteEmail(emailSender, { email, ownerName, token }) {
  try {
    const response = await emailSender.sendCollaboratorInviteEmail({ to: email, ownerName, inviteUrl: buildInviteUrl(token) });
    if (!response?.error) return true;
    console.error('Failed to send collaborator invite email', response.error);
    return false;
  } catch (error) {
    console.error('Failed to send collaborator invite email', error);
    return false;
  }
}

// Builds the 502 collaborator.invite.emailSendFailed.
function emailSendFailedError() {
  return new AppError({
    httpStatus: 502,
    error: CollaboratorErrorCode.INVITE_EMAIL_SEND_FAILED,
    messageCode: CollaboratorMessageCode.INVITE_EMAIL_SEND_FAILED,
    message: 'Could not send the invite email. Try again shortly.',
    details: {},
  });
}

// Takes the transaction-scoped advisory lock of the owner's invites, so concurrent invites count seats one at a time.
async function lockOwnerInvites(tx, ownerTrainerId) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${COLLABORATOR_INVITE_LOCK_PREFIX}:${ownerTrainerId}`}))`;
}

// Runs every check of a new invite, in order: live email, seat, daily cap (self invite is checked before).
async function assertInvitable(prisma, owner, email, now) {
  await expireStalePendingInvites(prisma, owner.id, now);
  await assertEmailNotLive(prisma, owner.id, email);
  await assertSeatAvailable(prisma, owner.id);
  await assertDailyInvitesNotReached(prisma, owner.id, now);
}

// Checks and inserts the PENDING invite in one transaction under the owner's lock, so the seat cap holds under concurrency.
function createInviteHoldingSeat(prisma, owner, { email, permissions, tokenHash, now }) {
  return prisma.$transaction(async (tx) => {
    await lockOwnerInvites(tx, owner.id);
    await assertInvitable(tx, owner, email, now);
    return createPendingCollaboration(tx, { ownerTrainerId: owner.id, email, permissions, tokenHash, now });
  });
}

/**
 * Invites a collaborator by email (owner on DIAMOND/BETA): stores a PENDING collaboration and emails the link. A failed email removes the invite again (only while still PENDING) and answers 502, so the owner can retry at once.
 * @param {object} prisma
 * @param {{ ownerUserId: string, email: string, permissions: object }} input
 * @param {{ emailSender?: object }} [dependencies]
 */
export async function inviteCollaborator(prisma, { ownerUserId, email, permissions }, { emailSender = emailHandler } = {}) {
  const owner = await requireInvitingOwner(prisma, ownerUserId);
  const fullPermissions = normalizePermissions(permissions);
  const normalizedEmail = normalizeCollaboratorEmail(email);
  const now = new Date();
  assertNotSelfInvite(owner, normalizedEmail);

  const token = generateCollaboratorInviteToken();
  const created = await createInviteHoldingSeat(prisma, owner, {
    email: normalizedEmail,
    permissions: fullPermissions,
    tokenHash: hashCollaboratorInviteToken(token),
    now,
  });
  const delivered = await deliverInviteEmail(emailSender, { email: normalizedEmail, ownerName: buildFullName(owner.user), token });
  if (!delivered) {
    await prisma.trainerCollaboration.deleteMany({ where: { id: created.id, status: CollaborationStatus.PENDING } });
    throw emailSendFailedError();
  }
  await recordMembershipEvent(prisma, { collaboration: created, actorUserId: ownerUserId, event: CollaboratorActivityEvent.INVITED });
  return serializeCollaboration(created, now);
}

/**
 * Lists the owner's pending, active and expired collaborations, newest invite first.
 * @param {object} prisma
 * @param {{ ownerUserId: string }} query
 * @returns {Promise<{ items: object[] }>}
 */
export async function listCollaborators(prisma, { ownerUserId }) {
  const collaborations = await prisma.trainerCollaboration.findMany({
    where: { ownerTrainer: { userId: ownerUserId }, status: { in: COLLABORATION_OWNER_LISTED_STATUSES } },
    orderBy: [{ invitedAt: 'desc' }, { id: 'asc' }],
    include: COLLABORATION_INCLUDE,
  });
  const now = new Date();
  return { items: collaborations.map((collaboration) => serializeCollaboration(collaboration, now)) };
}

/**
 * Replaces the permissions of a pending or active collaboration of the owner (missing areas become `none`); one ended meanwhile is 404 collaborator.notFound.
 * @param {object} prisma
 * @param {{ ownerUserId: string, collaborationId: string, permissions: object }} input
 */
export async function updateCollaboratorPermissions(prisma, { ownerUserId, collaborationId, permissions }) {
  const fullPermissions = normalizePermissions(permissions);
  const collaboration = await requireOwnedCollaboration(prisma, { ownerUserId, collaborationId });
  if (!COLLABORATION_LIVE_STATUSES.includes(collaboration.status)) throw collaborationNotFoundError();

  const { count } = await prisma.trainerCollaboration.updateMany({
    where: { id: collaboration.id, status: { in: COLLABORATION_LIVE_STATUSES } },
    data: { permissions: fullPermissions },
  });
  if (count === 0) throw collaborationNotFoundError();
  const updated = await prisma.trainerCollaboration.findUnique({ where: { id: collaboration.id }, include: COLLABORATION_INCLUDE });
  await recordMembershipEvent(prisma, {
    collaboration,
    actorUserId: ownerUserId,
    event: CollaboratorActivityEvent.PERMISSIONS_CHANGED,
  });
  return serializeCollaboration(updated);
}

// Builds the 409 collaborator.invite.notPending.
export function notPendingError() {
  return new ConflictAppError({
    error: CollaboratorErrorCode.INVITE_NOT_PENDING,
    messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING,
    message: 'This invite is no longer pending.',
    details: {},
  });
}

// Throws 429 collaborator.invite.resendCooldown with the seconds left.
function throwResendCooldown(remainingMs) {
  throw new AppError({
    httpStatus: 429,
    error: CollaboratorErrorCode.INVITE_RESEND_COOLDOWN,
    messageCode: CollaboratorMessageCode.INVITE_RESEND_COOLDOWN,
    message: 'Please wait before resending this invite.',
    details: { retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / MS_PER_SECOND)) },
  });
}

// Throws unless the invite can be sent again now: still pending, under the send cap and past the cooldown.
function assertResendAllowed(collaboration, now) {
  if (collaboration.status !== CollaborationStatus.PENDING) throw notPendingError();
  if (collaboration.sendCount >= COLLABORATOR_INVITE_MAX_SENDS) {
    throw new ConflictAppError({
      error: CollaboratorErrorCode.INVITE_MAX_SENDS,
      messageCode: CollaboratorMessageCode.INVITE_MAX_SENDS,
      message: 'This invite reached its resend limit.',
      details: {},
    });
  }
  const remainingMs = collaboration.lastSentAt.getTime() + COLLABORATOR_INVITE_RESEND_COOLDOWN_MS - now.getTime();
  if (remainingMs > 0) throwResendCooldown(remainingMs);
}

// Throws why a resend claim matched no row, read again from the stored invite: notPending, maxSends or the cooldown.
async function throwLostResendClaim(prisma, collaborationId, now) {
  const current = await prisma.trainerCollaboration.findUnique({ where: { id: collaborationId } });
  if (!current) throw notPendingError();
  assertResendAllowed(current, now);
  throwResendCooldown(COLLABORATOR_INVITE_RESEND_COOLDOWN_MS);
}

// Counts the resend (new token, new expiry) only if the invite did not change meanwhile; throws why otherwise.
async function claimResend(prisma, collaboration, { tokenHash, now }) {
  const { count } = await prisma.trainerCollaboration.updateMany({
    where: {
      id: collaboration.id,
      status: CollaborationStatus.PENDING,
      sendCount: { lt: COLLABORATOR_INVITE_MAX_SENDS },
      lastSentAt: { lte: new Date(now.getTime() - COLLABORATOR_INVITE_RESEND_COOLDOWN_MS) },
    },
    data: {
      tokenHash,
      lastSentAt: now,
      expiresAt: new Date(now.getTime() + COLLABORATOR_INVITE_TTL_MS),
      sendCount: { increment: 1 },
    },
  });
  if (count === 0) await throwLostResendClaim(prisma, collaboration.id, now);
}

// Puts back the send bookkeeping of a resend whose email failed, so the attempt costs no cooldown nor send.
async function rollbackResend(prisma, previous) {
  try {
    await prisma.trainerCollaboration.update({
      where: { id: previous.id },
      data: {
        tokenHash: previous.tokenHash,
        lastSentAt: previous.lastSentAt,
        expiresAt: previous.expiresAt,
        sendCount: previous.sendCount,
      },
    });
  } catch (error) {
    console.error('Failed to roll back collaborator invite resend', error);
  }
}

/**
 * Sends a pending invite again with a new link (the previous link stops working) and 7 more days.
 * @param {object} prisma
 * @param {{ ownerUserId: string, collaborationId: string }} input
 * @param {{ emailSender?: object }} [dependencies]
 */
export async function resendCollaboratorInvite(prisma, { ownerUserId, collaborationId }, { emailSender = emailHandler } = {}) {
  const collaboration = await requireOwnedCollaboration(prisma, { ownerUserId, collaborationId });
  await assertCanUseCollaborators(prisma, collaboration.ownerTrainerId);
  const now = new Date();
  assertResendAllowed(collaboration, now);
  await assertDailyInvitesNotReached(prisma, collaboration.ownerTrainerId, now);

  const token = generateCollaboratorInviteToken();
  await claimResend(prisma, collaboration, { tokenHash: hashCollaboratorInviteToken(token), now });
  const owner = await prisma.user.findUnique({ where: { id: ownerUserId }, select: { firstName: true, lastName: true } });
  const delivered = await deliverInviteEmail(emailSender, { email: collaboration.email, ownerName: buildFullName(owner), token });
  if (!delivered) {
    await rollbackResend(prisma, collaboration);
    throw emailSendFailedError();
  }
  const updated = await prisma.trainerCollaboration.findUnique({ where: { id: collaboration.id }, include: COLLABORATION_INCLUDE });
  return serializeCollaboration(updated, now);
}

/**
 * Ends a collaboration of the owner: a pending or expired invite becomes REVOKED, an active collaborator REMOVED. Works whatever the owner's plan, so an owner who lost DIAMOND can still clean up.
 * @param {object} prisma
 * @param {{ ownerUserId: string, collaborationId: string }} input
 * @returns {Promise<{ id: string, status: string }>}
 */
export async function removeCollaborator(prisma, { ownerUserId, collaborationId }) {
  const collaboration = await requireOwnedCollaboration(prisma, { ownerUserId, collaborationId });
  const removal = REMOVAL_BY_STATUS[collaboration.status];
  if (!removal) throw collaborationNotFoundError();

  const { count } = await prisma.trainerCollaboration.updateMany({
    where: { id: collaboration.id, status: collaboration.status },
    data: { status: removal.status, endedAt: new Date() },
  });
  if (count === 0) throw collaborationNotFoundError();
  await recordMembershipEvent(prisma, { collaboration, actorUserId: ownerUserId, event: removal.event });
  return { id: collaboration.id, status: removal.status };
}
