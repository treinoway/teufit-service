// Collaborators: a DIAMOND/BETA trainer (owner) lets other users work inside their account, limited per area.

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// Request header the web app sends while acting inside an owner's account (lowercase, as Fastify exposes it).
export const COLLABORATION_HEADER = 'x-teufit-collaboration';

// Areas of the owner's account a collaborator can be given access to.
export const CollaboratorArea = Object.freeze({
  STUDENTS: 'students',
  LIBRARY: 'library',
  ANAMNESES: 'anamneses',
  FEEDBACKS: 'feedbacks',
  CHALLENGES: 'challenges',
  AI: 'ai',
  FINANCE: 'finance',
});

export const collaboratorAreaValues = Object.freeze(Object.values(CollaboratorArea));

// Access levels per area: view = reads (GET/HEAD), edit = reads and writes.
export const CollaboratorLevel = Object.freeze({
  NONE: 'none',
  VIEW: 'view',
  EDIT: 'edit',
});

export const collaboratorLevelValues = Object.freeze(Object.values(CollaboratorLevel));

// Rank of each level, so a granted level satisfies every lower one.
export const COLLABORATOR_LEVEL_RANK = Object.freeze({
  [CollaboratorLevel.NONE]: 0,
  [CollaboratorLevel.VIEW]: 1,
  [CollaboratorLevel.EDIT]: 2,
});

// iArnold is used or not ("usar"): no view-only level.
export const COLLABORATOR_AI_LEVELS = Object.freeze([CollaboratorLevel.NONE, CollaboratorLevel.EDIT]);

// iArnold reads every student with their anamnesis answers and writes routines and library items, so ai: edit needs at least these levels.
export const COLLABORATOR_AI_PREREQUISITES = Object.freeze({
  [CollaboratorArea.STUDENTS]: CollaboratorLevel.EDIT,
  [CollaboratorArea.LIBRARY]: CollaboratorLevel.EDIT,
  [CollaboratorArea.ANAMNESES]: CollaboratorLevel.VIEW,
});

// Lifecycle: PENDING -> ACTIVE | DECLINED | EXPIRED | REVOKED; ACTIVE -> REMOVED (owner) | LEFT (collaborator).
export const CollaborationStatus = Object.freeze({
  PENDING: 'PENDING',
  ACTIVE: 'ACTIVE',
  DECLINED: 'DECLINED',
  EXPIRED: 'EXPIRED',
  REVOKED: 'REVOKED',
  REMOVED: 'REMOVED',
  LEFT: 'LEFT',
});

export const collaborationStatusValues = Object.freeze(Object.values(CollaborationStatus));

// Statuses that hold a seat of the owner (and the partial unique index on owner + email).
export const COLLABORATION_LIVE_STATUSES = Object.freeze([CollaborationStatus.PENDING, CollaborationStatus.ACTIVE]);

// Statuses the owner's list shows: the live ones and invites stored as expired (so the owner sees "Expirado").
export const COLLABORATION_OWNER_LISTED_STATUSES = Object.freeze([...COLLABORATION_LIVE_STATUSES, CollaborationStatus.EXPIRED]);

export const CollaboratorActivityKind = Object.freeze({
  ACTION: 'action',
  MEMBERSHIP: 'membership',
});

export const CollaboratorActivityVerb = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
});

export const CollaboratorActivityEvent = Object.freeze({
  INVITED: 'invited',
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  PERMISSIONS_CHANGED: 'permissionsChanged',
  REMOVED: 'removed',
  LEFT: 'left',
  REVOKED: 'revoked',
});

// Activity verb of each write method of an acting request.
export const COLLABORATOR_VERB_BY_METHOD = Object.freeze({
  POST: CollaboratorActivityVerb.CREATE,
  PUT: CollaboratorActivityVerb.UPDATE,
  PATCH: CollaboratorActivityVerb.UPDATE,
  DELETE: CollaboratorActivityVerb.DELETE,
});

// Methods that only read, so they need the view level.
export const COLLABORATOR_READ_METHODS = Object.freeze(['GET', 'HEAD']);

export const COLLABORATOR_CAP = 5;
export const COLLABORATOR_INVITE_TTL_MS = 7 * DAY_MS;
export const COLLABORATOR_INVITE_RESEND_COOLDOWN_MS = HOUR_MS;
export const COLLABORATOR_INVITE_MAX_SENDS = 5;
export const COLLABORATOR_INVITE_DAILY_MAX = 20;
export const COLLABORATOR_INVITE_DAILY_WINDOW_MS = DAY_MS;
export const COLLABORATOR_INVITE_TOKEN_BYTES = 32;
// Key namespace of the per-owner advisory lock serializing new invites (seat cap under concurrency).
export const COLLABORATOR_INVITE_LOCK_PREFIX = 'collaborator-invite';
export const COLLABORATOR_LAST_ACTIVE_THROTTLE_MS = 5 * MINUTE_MS;
export const COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT = 20;
export const COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX = 50;

// Status stored on an acting write the collaborator was not allowed to do (permissionDenied / routeNotAllowed).
export const COLLABORATOR_DENIED_STATUS = 403;

// Path of the web page that answers an invite; the email links to `${web.baseUrl}${path}?token=...`.
export const COLLABORATOR_INVITE_WEB_PATH = '/colaborar';

// Trainer routes a collaborator can never reach while acting, whatever the permissions (deny is also the default for untagged routes).
export const COLLABORATOR_NEVER_DELEGABLE_ROUTES = Object.freeze([
  '/trainer',
  '/trainer/branding',
  '/trainer/branding/logo',
  '/trainer/branding/cover',
  '/trainer/feedback',
  '/trainer/collaborators',
  '/trainer/collaborators/:id',
  '/trainer/collaborators/:id/resend',
  '/trainer/collaborators/:id/activity',
  '/trainer/platform-plan',
  '/trainer/platform-plan/checkout',
  '/trainer/platform-plan/cancel',
  '/trainer/platform-plan/reactivate',
  '/trainer/platform-plan/change',
  '/trainer/platform-plan/change/preview',
  '/trainer/platform-plan/catalog',
  '/trainer/platform-plan/payments',
  '/trainer/platform-plan/active-students',
  '/trainer/platform-plan/portal',
  '/trainer/import/primecoaching/preview',
  '/trainer/imported-students',
  '/trainer/imported-students/invite',
  '/trainer/imported-students/:id',
]);

export const CollaboratorErrorCode = Object.freeze({
  PLAN_REQUIRED: 'COLLABORATOR_PLAN_REQUIRED',
  LIMIT_REACHED: 'COLLABORATOR_LIMIT_REACHED',
  NOT_FOUND: 'COLLABORATOR_NOT_FOUND',
  ACCESS_DENIED: 'COLLABORATOR_ACCESS_DENIED',
  OWNER_PLAN_INACTIVE: 'COLLABORATOR_OWNER_PLAN_INACTIVE',
  PERMISSION_DENIED: 'COLLABORATOR_PERMISSION_DENIED',
  ROUTE_NOT_ALLOWED: 'COLLABORATOR_ROUTE_NOT_ALLOWED',
  INVITE_SELF_INVITE: 'COLLABORATOR_INVITE_SELF_INVITE',
  INVITE_ALREADY_EXISTS: 'COLLABORATOR_INVITE_ALREADY_EXISTS',
  INVITE_NOT_FOUND: 'COLLABORATOR_INVITE_NOT_FOUND',
  INVITE_EXPIRED: 'COLLABORATOR_INVITE_EXPIRED',
  INVITE_EMAIL_MISMATCH: 'COLLABORATOR_INVITE_EMAIL_MISMATCH',
  INVITE_EMAIL_NOT_VERIFIED: 'COLLABORATOR_INVITE_EMAIL_NOT_VERIFIED',
  INVITE_NOT_PENDING: 'COLLABORATOR_INVITE_NOT_PENDING',
  INVITE_RESEND_COOLDOWN: 'COLLABORATOR_INVITE_RESEND_COOLDOWN',
  INVITE_MAX_SENDS: 'COLLABORATOR_INVITE_MAX_SENDS',
  INVITE_DAILY_LIMIT: 'COLLABORATOR_INVITE_DAILY_LIMIT',
  INVITE_EMAIL_SEND_FAILED: 'COLLABORATOR_INVITE_EMAIL_SEND_FAILED',
});

// Stable messageCodes of the feature (client i18n contract: never rename).
export const CollaboratorMessageCode = Object.freeze({
  PLAN_REQUIRED: 'collaborator.planRequired',
  LIMIT_REACHED: 'collaborator.limitReached',
  NOT_FOUND: 'collaborator.notFound',
  ACCESS_DENIED: 'collaborator.accessDenied',
  OWNER_PLAN_INACTIVE: 'collaborator.ownerPlanInactive',
  PERMISSION_DENIED: 'collaborator.permissionDenied',
  ROUTE_NOT_ALLOWED: 'collaborator.routeNotAllowed',
  INVITE_SELF_INVITE: 'collaborator.invite.selfInvite',
  INVITE_ALREADY_EXISTS: 'collaborator.invite.alreadyExists',
  INVITE_NOT_FOUND: 'collaborator.invite.notFound',
  INVITE_EXPIRED: 'collaborator.invite.expired',
  INVITE_EMAIL_MISMATCH: 'collaborator.invite.emailMismatch',
  INVITE_EMAIL_NOT_VERIFIED: 'collaborator.invite.emailNotVerified',
  INVITE_NOT_PENDING: 'collaborator.invite.notPending',
  INVITE_RESEND_COOLDOWN: 'collaborator.invite.resendCooldown',
  INVITE_MAX_SENDS: 'collaborator.invite.maxSends',
  INVITE_DAILY_LIMIT: 'collaborator.invite.dailyLimit',
  INVITE_EMAIL_SEND_FAILED: 'collaborator.invite.emailSendFailed',
});
