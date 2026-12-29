import { describe, it, expect } from 'vitest';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { PLAN_LIMITS, PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  CollaboratorActivityEvent,
  COLLABORATION_HEADER,
  COLLABORATOR_CAP,
  COLLABORATOR_AI_LEVELS,
  COLLABORATOR_INVITE_TTL_MS,
  COLLABORATOR_INVITE_RESEND_COOLDOWN_MS,
  COLLABORATOR_INVITE_MAX_SENDS,
  COLLABORATOR_INVITE_DAILY_MAX,
  COLLABORATOR_LAST_ACTIVE_THROTTLE_MS,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
  COLLABORATOR_NEVER_DELEGABLE_ROUTES,
} from '../../src/constants/collaborator.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const COLLABORATOR_TIERS = [PLATFORM_PLAN_TIERS.DIAMOND, PLATFORM_PLAN_TIERS.BETA];
// Every tier that is neither DIAMOND nor BETA.
const OTHER_TIERS = Object.values(PLATFORM_PLAN_TIERS).filter((tier) => !COLLABORATOR_TIERS.includes(tier));

const CONTRACT_MESSAGE_CODES = [
  'collaborator.planRequired',
  'collaborator.limitReached',
  'collaborator.notFound',
  'collaborator.accessDenied',
  'collaborator.ownerPlanInactive',
  'collaborator.permissionDenied',
  'collaborator.routeNotAllowed',
  'collaborator.invite.selfInvite',
  'collaborator.invite.alreadyExists',
  'collaborator.invite.notFound',
  'collaborator.invite.expired',
  'collaborator.invite.emailMismatch',
  'collaborator.invite.emailNotVerified',
  'collaborator.invite.notPending',
  'collaborator.invite.resendCooldown',
  'collaborator.invite.maxSends',
  'collaborator.invite.dailyLimit',
  'collaborator.invite.emailSendFailed',
];

describe('src/constants/collaborator.js', () => {
  it('should name the acting header x-teufit-collaboration (lowercase, as Fastify exposes it)', () => {
    expect(COLLABORATION_HEADER).toBe('x-teufit-collaboration');
  });

  it('should list the seven areas of the plan', () => {
    expect(Object.values(CollaboratorArea).sort()).toEqual(
      ['ai', 'anamneses', 'challenges', 'feedbacks', 'finance', 'library', 'students'].sort(),
    );
  });

  it('should list the levels none, view and edit', () => {
    expect(CollaboratorLevel).toEqual({ NONE: 'none', VIEW: 'view', EDIT: 'edit' });
  });

  it('should only allow none and edit on the ai area', () => {
    expect([...COLLABORATOR_AI_LEVELS].sort()).toEqual([CollaboratorLevel.EDIT, CollaboratorLevel.NONE].sort());
  });

  it('should list the lifecycle statuses of a collaboration', () => {
    expect(CollaborationStatus).toEqual({
      PENDING: 'PENDING',
      ACTIVE: 'ACTIVE',
      DECLINED: 'DECLINED',
      EXPIRED: 'EXPIRED',
      REVOKED: 'REVOKED',
      REMOVED: 'REMOVED',
      LEFT: 'LEFT',
    });
  });

  it('should keep the limits of the plan: cap 5, TTL 7 days, cooldown 1 h, 5 sends, 20 invites a day', () => {
    expect({
      cap: COLLABORATOR_CAP,
      ttl: COLLABORATOR_INVITE_TTL_MS,
      cooldown: COLLABORATOR_INVITE_RESEND_COOLDOWN_MS,
      maxSends: COLLABORATOR_INVITE_MAX_SENDS,
      daily: COLLABORATOR_INVITE_DAILY_MAX,
    }).toEqual({ cap: 5, ttl: 7 * DAY_MS, cooldown: HOUR_MS, maxSends: 5, daily: 20 });
  });

  it('should touch lastActiveAt at most every 5 minutes', () => {
    expect(COLLABORATOR_LAST_ACTIVE_THROTTLE_MS).toBe(5 * MINUTE_MS);
  });

  it('should page the activity log by 20 by default and at most 50', () => {
    expect([COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT, COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX]).toEqual([20, 50]);
  });

  it('should keep the activity kinds, verbs and membership events of the plan', () => {
    expect(CollaboratorActivityKind).toEqual({ ACTION: 'action', MEMBERSHIP: 'membership' });
    expect(CollaboratorActivityVerb).toEqual({ CREATE: 'create', UPDATE: 'update', DELETE: 'delete' });
    expect(Object.values(CollaboratorActivityEvent).sort()).toEqual(
      ['accepted', 'declined', 'invited', 'left', 'permissionsChanged', 'removed', 'revoked'].sort(),
    );
  });

  it('should hold exactly the messageCodes of the contract', () => {
    expect(Object.values(CollaboratorMessageCode).sort()).toEqual([...CONTRACT_MESSAGE_CODES].sort());
  });

  it.each(CONTRACT_MESSAGE_CODES)('should translate %s in pt-BR and en-US', (messageCode) => {
    expect(ptBR.errors[messageCode]).toEqual(expect.any(String));
    expect(enUS.errors[messageCode]).toEqual(expect.any(String));
  });

  describe('COLLABORATOR_NEVER_DELEGABLE_ROUTES', () => {
    it.each([
      '/trainer/platform-plan',
      '/trainer/platform-plan/checkout',
      '/trainer/branding',
      '/trainer/collaborators',
      '/trainer/collaborators/:id',
      '/trainer/collaborators/:id/activity',
      '/trainer/feedback',
      '/trainer',
    ])('should list %s', (url) => {
      expect(COLLABORATOR_NEVER_DELEGABLE_ROUTES).toContain(url);
    });

    it('should be frozen', () => {
      expect(Object.isFrozen(COLLABORATOR_NEVER_DELEGABLE_ROUTES)).toBe(true);
    });
  });
});

describe('PLAN_LIMITS[*].collaboratorCap', () => {
  it.each(COLLABORATOR_TIERS)('should allow 5 collaborators on %s', (tier) => {
    expect(PLAN_LIMITS[tier].collaboratorCap).toBe(COLLABORATOR_CAP);
  });

  it.each(OTHER_TIERS)('should allow no collaborator on %s', (tier) => {
    expect(PLAN_LIMITS[tier].collaboratorCap).toBe(0);
  });
});
