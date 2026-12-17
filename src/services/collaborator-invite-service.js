import { AppError, ForbiddenAppError, NotFoundAppError } from '../errors/app-error.js';
import { findUserIdByEmailCaseInsensitive } from '../helpers/email-lookup.js';
import {
  buildFullName,
  hashCollaboratorInviteToken,
  maskEmail,
  normalizeCollaboratorEmail,
  withAllAreas,
} from '../helpers/collaborator-invite.js';
import {
  CollaborationStatus,
  CollaboratorActivityEvent,
  CollaboratorErrorCode,
  CollaboratorMessageCode,
} from '../constants/collaborator.js';
import { allowsCollaborators, getTrainerPlan, serializePlanLimits } from './platform-plan-service.js';
import { isUserEmailVerified } from './email-verified-guard.js';
import { collaborationNotFoundError, recordMembershipEvent } from './collaborator-activity-service.js';
import { notPendingError } from './collaborator-service.js';

const OWNER_INCLUDE = Object.freeze({
  ownerTrainer: { select: { id: true, user: { select: { firstName: true, lastName: true, avatarUrl: true } } } },
});

// Builds the 404 collaborator.invite.notFound.
function inviteNotFoundError() {
  return new NotFoundAppError({
    error: CollaboratorErrorCode.INVITE_NOT_FOUND,
    messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND,
    message: 'Invite not found.',
    details: {},
  });
}

// Builds the 410 collaborator.invite.expired.
function inviteExpiredError() {
  return new AppError({
    httpStatus: 410,
    error: CollaboratorErrorCode.INVITE_EXPIRED,
    messageCode: CollaboratorMessageCode.INVITE_EXPIRED,
    message: 'This invite has expired.',
    details: {},
  });
}

// Whether an invite is expired: stored as EXPIRED, or still pending past its TTL.
function isExpiredInvite(invite, now) {
  if (invite.status === CollaborationStatus.EXPIRED) return true;
  return invite.status === CollaborationStatus.PENDING && invite.expiresAt < now;
}

// Serializes the owner of a collaboration as the collaborator sees it.
function serializeOwner(ownerTrainer) {
  const user = ownerTrainer?.user;
  return { name: buildFullName(user) || null, avatarUrl: user?.avatarUrl ?? null };
}

// Loads an invite by the raw token of its link, else 404 collaborator.invite.notFound.
async function requireInviteByToken(prisma, token) {
  const invite = await prisma.trainerCollaboration.findUnique({
    where: { tokenHash: hashCollaboratorInviteToken(token) },
    include: OWNER_INCLUDE,
  });
  if (!invite) throw inviteNotFoundError();
  return invite;
}

// Loads an invite by id, else 404 collaborator.invite.notFound.
async function requireInviteById(prisma, collaborationId) {
  const invite = await prisma.trainerCollaboration.findUnique({ where: { id: collaborationId }, include: OWNER_INCLUDE });
  if (!invite) throw inviteNotFoundError();
  return invite;
}

/**
 * Public preview of an invite link: owner name, masked email, whether the email has an account and the status.
 * @param {object} prisma
 * @param {{ token: string }} query
 */
export async function previewCollaboratorInvite(prisma, { token }) {
  const invite = await requireInviteByToken(prisma, token);
  if (isExpiredInvite(invite, new Date())) throw inviteExpiredError();
  const accountId = await findUserIdByEmailCaseInsensitive(prisma, invite.email);
  return {
    ownerName: serializeOwner(invite.ownerTrainer).name,
    emailMasked: maskEmail(invite.email),
    accountExists: Boolean(accountId),
    status: invite.status,
  };
}

// Throws unless the answering user is the invited email (403 emailMismatch), verified when `requireVerified` (403 emailNotVerified).
async function assertInvitedUser(prisma, invite, userId, { requireVerified }) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  if (!user || normalizeCollaboratorEmail(user.email) !== invite.email) {
    throw new ForbiddenAppError({
      error: CollaboratorErrorCode.INVITE_EMAIL_MISMATCH,
      messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      message: 'This invite was sent to another email.',
      details: {},
    });
  }
  if (!requireVerified || (await isUserEmailVerified(prisma, userId))) return;
  throw new ForbiddenAppError({
    error: CollaboratorErrorCode.INVITE_EMAIL_NOT_VERIFIED,
    messageCode: CollaboratorMessageCode.INVITE_EMAIL_NOT_VERIFIED,
    message: 'Confirm your email to answer this invite.',
    details: {},
  });
}

// Throws unless the invite can still be answered: 410 expired (stored or past its TTL), then 409 notPending.
function assertAnswerable(invite, now) {
  if (isExpiredInvite(invite, now)) throw inviteExpiredError();
  if (invite.status !== CollaborationStatus.PENDING) throw notPendingError();
}

// Moves a pending, unexpired invite to `data` only if nobody answered or revoked it meanwhile (409 otherwise).
async function answerInvite(prisma, invite, data, now) {
  const { count } = await prisma.trainerCollaboration.updateMany({
    where: { id: invite.id, status: CollaborationStatus.PENDING, expiresAt: { gte: now } },
    data,
  });
  if (count === 0) throw notPendingError();
}

/**
 * Builds the collaboration as the collaborator sees it, with the owner's current plan.
 * @param {object} prisma
 * @param {object} collaboration - row with `ownerTrainer` (OWNER_INCLUDE)
 */
async function serializeMyCollaboration(prisma, collaboration) {
  const { tier, limits } = await getTrainerPlan(prisma, collaboration.ownerTrainerId);
  return {
    id: collaboration.id,
    status: collaboration.status,
    owner: serializeOwner(collaboration.ownerTrainer),
    permissions: withAllAreas(collaboration.permissions),
    ownerPlanActive: allowsCollaborators(limits),
    ownerPlan: { tier, limits: serializePlanLimits(limits) },
    acceptedAt: collaboration.acceptedAt ?? null,
    lastActiveAt: collaboration.lastActiveAt ?? null,
  };
}

// Accepts a loaded invite for the user (verified email required when `requireVerified`) and answers the active collaboration.
async function acceptLoadedInvite(prisma, invite, userId, { requireVerified }) {
  await assertInvitedUser(prisma, invite, userId, { requireVerified });
  const now = new Date();
  assertAnswerable(invite, now);
  await answerInvite(prisma, invite, { status: CollaborationStatus.ACTIVE, collaboratorUserId: userId, acceptedAt: now }, now);
  await recordMembershipEvent(prisma, { collaboration: invite, actorUserId: userId, event: CollaboratorActivityEvent.ACCEPTED });
  return serializeMyCollaboration(prisma, { ...invite, status: CollaborationStatus.ACTIVE, collaboratorUserId: userId, acceptedAt: now });
}

// Declines a loaded invite for the user (verified email required when `requireVerified`), never binding the user to it.
async function declineLoadedInvite(prisma, invite, userId, { requireVerified }) {
  await assertInvitedUser(prisma, invite, userId, { requireVerified });
  const now = new Date();
  assertAnswerable(invite, now);
  await answerInvite(prisma, invite, { status: CollaborationStatus.DECLINED, endedAt: now }, now);
  await recordMembershipEvent(prisma, { collaboration: invite, actorUserId: userId, event: CollaboratorActivityEvent.DECLINED });
  return { id: invite.id, status: CollaborationStatus.DECLINED };
}

// Accepts the invite of a link token for the logged-in user, whose email must be the invited one (the emailed token proves the inbox, so no verification).
export async function acceptCollaboratorInviteByToken(prisma, { userId, token }) {
  return acceptLoadedInvite(prisma, await requireInviteByToken(prisma, token), userId, { requireVerified: false });
}

// Accepts a pending invite by id (in-app list) for the logged-in user, whose verified email must be the invited one.
export async function acceptCollaboratorInvite(prisma, { userId, collaborationId }) {
  return acceptLoadedInvite(prisma, await requireInviteById(prisma, collaborationId), userId, { requireVerified: true });
}

// Declines the invite of a link token for the logged-in user, whose email must be the invited one (the emailed token proves the inbox, so no verification).
export async function declineCollaboratorInviteByToken(prisma, { userId, token }) {
  return declineLoadedInvite(prisma, await requireInviteByToken(prisma, token), userId, { requireVerified: false });
}

// Declines a pending invite by id for the logged-in user, whose verified email must be the invited one.
export async function declineCollaboratorInvite(prisma, { userId, collaborationId }) {
  return declineLoadedInvite(prisma, await requireInviteById(prisma, collaborationId), userId, { requireVerified: true });
}

// Serializes a pending invite addressed to the user.
function serializeMyInvite(invite) {
  return {
    id: invite.id,
    status: invite.status,
    owner: serializeOwner(invite.ownerTrainer),
    permissions: withAllAreas(invite.permissions),
    invitedAt: invite.invitedAt,
    expiresAt: invite.expiresAt,
  };
}

// Lists the pending, unexpired invites addressed to the user's email; none while the email is not verified.
async function listPendingInvitesFor(prisma, userId, now) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { email: true } });
  const email = normalizeCollaboratorEmail(user?.email);
  if (!email || !(await isUserEmailVerified(prisma, userId))) return [];
  const invites = await prisma.trainerCollaboration.findMany({
    where: { email, status: CollaborationStatus.PENDING, expiresAt: { gte: now } },
    orderBy: [{ invitedAt: 'desc' }, { id: 'asc' }],
    include: OWNER_INCLUDE,
  });
  return invites.map(serializeMyInvite);
}

/**
 * Lists where the user collaborates (active collaborations with the owner's plan) and the invites waiting for an answer.
 * @param {object} prisma
 * @param {{ userId: string }} query
 * @returns {Promise<{ items: object[], invites: object[] }>}
 */
export async function listMyCollaborations(prisma, { userId }) {
  const active = await prisma.trainerCollaboration.findMany({
    where: { collaboratorUserId: userId, status: CollaborationStatus.ACTIVE },
    orderBy: [{ acceptedAt: 'desc' }, { id: 'asc' }],
    include: OWNER_INCLUDE,
  });
  const items = await Promise.all(active.map((collaboration) => serializeMyCollaboration(prisma, collaboration)));
  return { items, invites: await listPendingInvitesFor(prisma, userId, new Date()) };
}

/**
 * The collaborator leaves an active collaboration (LEFT); someone else's or an ended one is 404 collaborator.notFound.
 * @param {object} prisma
 * @param {{ userId: string, collaborationId: string }} input
 * @returns {Promise<{ id: string, status: string }>}
 */
export async function leaveCollaboration(prisma, { userId, collaborationId }) {
  const collaboration = await prisma.trainerCollaboration.findFirst({
    where: { id: collaborationId, collaboratorUserId: userId, status: CollaborationStatus.ACTIVE },
    select: { id: true, ownerTrainerId: true },
  });
  if (!collaboration) throw collaborationNotFoundError();
  const { count } = await prisma.trainerCollaboration.updateMany({
    where: { id: collaboration.id, status: CollaborationStatus.ACTIVE },
    data: { status: CollaborationStatus.LEFT, endedAt: new Date() },
  });
  if (count === 0) throw collaborationNotFoundError();
  await recordMembershipEvent(prisma, { collaboration, actorUserId: userId, event: CollaboratorActivityEvent.LEFT });
  return { id: collaboration.id, status: CollaborationStatus.LEFT };
}
