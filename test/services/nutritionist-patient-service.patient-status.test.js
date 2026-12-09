import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getPatientStatus } from '../../src/services/nutritionist-patient-service.js';
import { listPatientInvites } from '../../src/services/patient-invite-service.js';
import { PatientInviteStatus, PatientLinkStatus, PlanStatus } from '../../src/constants/nutrition.js';
import {
  STUDENT_INVITE_TTL_MS as INVITE_TTL_MS,
  STUDENT_INVITE_RESEND_COOLDOWN_MS as RESEND_COOLDOWN_MS,
} from '../../src/constants/student-invite.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';

vi.mock('../../src/config/s3-bucket-handler.js', () => ({ default: { resolveUrl: vi.fn() } }));
vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendPatientInviteEmail: vi.fn(), sendExistingUserPatientInviteEmail: vi.fn() },
}));

const PatientStatus = Object.freeze({ NONE: 'none', INVITED: 'invited', DECLINED: 'declined', LINKED: 'linked' });
const NOW = new Date('2026-12-08T12:00:00.000Z');
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;
const NUTRITIONIST_ID = 'nutritionist-1';
const OTHER_NUTRITIONIST_ID = 'nutritionist-2';
const PATIENT_ID = 'patient-1';
const UNKNOWN_PATIENT_ID = 'patient-missing';
const PATIENT_EMAIL = 'Maria.Silva@Example.com';
const STORED_INVITE_EMAIL = PATIENT_EMAIL.toLowerCase();
const PUBLISHED_AT = new Date('2026-12-01T10:00:00.000Z');
const NOTHING = Object.freeze({ status: PatientStatus.NONE, invite: null, plan: null });

// Patient user row (the email has mixed case, invites store it lowercased).
function patientUser(overrides = {}) {
  return {
    id: PATIENT_ID,
    email: PATIENT_EMAIL,
    firstName: 'Maria',
    lastName: 'Silva',
    birthDate: new Date('1995-03-10T00:00:00.000Z'),
    deletedAt: null,
    ...overrides,
  };
}

// Active nutritionist-patient link row.
function linkRow(overrides = {}) {
  return {
    id: 'link-1',
    nutritionistId: NUTRITIONIST_ID,
    patientId: PATIENT_ID,
    status: PatientLinkStatus.ACTIVE,
    deletedAt: null,
    createdAt: new Date(NOW.getTime() - 10 * MS_PER_DAY),
    ...overrides,
  };
}

// Pending invite row of the nutritionist for the patient email, resendable now.
function inviteRow(overrides = {}) {
  return {
    id: 'invite-1',
    nutritionistId: NUTRITIONIST_ID,
    email: STORED_INVITE_EMAIL,
    status: PatientInviteStatus.PENDING,
    patientId: null,
    expiresAt: new Date(NOW.getTime() + INVITE_TTL_MS),
    acceptedAt: null,
    revokedAt: null,
    lastSentAt: new Date(NOW.getTime() - RESEND_COOLDOWN_MS - MS_PER_MINUTE),
    sendCount: 1,
    createdAt: new Date(NOW.getTime() - 2 * MS_PER_DAY),
    ...overrides,
  };
}

// Diet plan row written by the nutritionist for the patient.
function planRow(overrides = {}) {
  return {
    id: 'plan-1',
    nutritionistId: NUTRITIONIST_ID,
    assigneeId: PATIENT_ID,
    status: PlanStatus.DRAFT,
    objective: 'maintain',
    publishedAt: null,
    firstPublishedAt: null,
    publishedSnapshot: null,
    hasUnpublishedChanges: false,
    ...overrides,
  };
}

// In-memory world with the patient user plus the given links, invites and plans.
function createWorld({ users = [patientUser()], links = [], invites = [], plans = [] } = {}) {
  return createBillingWorld({ user: users, nutritionistPatient: links, patientInvite: invites, dietProtocol: plans });
}

// Status of PATIENT_ID (or another id) as NUTRITIONIST_ID sees it.
function statusOf(world, patientId = PATIENT_ID) {
  return getPatientStatus(world.prisma, { nutritionistId: NUTRITIONIST_ID, patientId });
}

// The invite as GET /nutritionist/patient-invites lists it.
async function listedInvite(world, inviteId) {
  const { items } = await listPatientInvites(world.prisma, { nutritionistId: NUTRITIONIST_ID });
  return items.find((item) => item.id === inviteId);
}

describe('getPatientStatus (nutritionist-patient-service)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('when the patient is actively linked', () => {
    it('should answer linked with no invite and a null plan when no plan exists', async () => {
      const world = createWorld({ links: [linkRow()] });

      const result = await statusOf(world);

      expect(result).toEqual({ status: PatientStatus.LINKED, invite: null, plan: null });
    });

    it('should never create a plan', async () => {
      const world = createWorld({ links: [linkRow()] });

      await statusOf(world);

      expect(world.rows('dietProtocol')).toEqual([]);
    });

    it('should return the published plan summary used by the patient rows', async () => {
      const world = createWorld({
        links: [linkRow()],
        plans: [planRow({ status: PlanStatus.PUBLISHED, publishedAt: PUBLISHED_AT, hasUnpublishedChanges: true })],
      });

      const result = await statusOf(world);

      expect(result).toEqual({
        status: PatientStatus.LINKED,
        invite: null,
        plan: { id: 'plan-1', status: PlanStatus.PUBLISHED, publishedAt: PUBLISHED_AT.toISOString(), hasUnpublishedChanges: true },
      });
    });

    it('should report a draft plan with a null publishedAt and no unpublished changes', async () => {
      const world = createWorld({ links: [linkRow()], plans: [planRow({ hasUnpublishedChanges: true })] });

      const result = await statusOf(world);

      expect(result.plan).toEqual({ id: 'plan-1', status: PlanStatus.DRAFT, publishedAt: null, hasUnpublishedChanges: false });
    });

    it('should ignore the plan another nutritionist wrote for the same patient', async () => {
      const world = createWorld({
        links: [linkRow()],
        plans: [planRow({ id: 'plan-other', nutritionistId: OTHER_NUTRITIONIST_ID, status: PlanStatus.PUBLISHED, publishedAt: PUBLISHED_AT })],
      });

      const result = await statusOf(world);

      expect(result.plan).toBeNull();
    });

    it('should answer linked without an invite even when an invite row still exists', async () => {
      const world = createWorld({ links: [linkRow()], invites: [inviteRow({ status: PatientInviteStatus.DECLINED })] });

      const result = await statusOf(world);

      expect(result).toEqual({ status: PatientStatus.LINKED, invite: null, plan: null });
    });
  });

  describe('when the patient is not linked but was invited', () => {
    it('should answer invited with the pending invite as the invite list returns it', async () => {
      const world = createWorld({ invites: [inviteRow()] });

      const result = await statusOf(world);

      expect(result).toEqual({ status: PatientStatus.INVITED, invite: await listedInvite(world, 'invite-1'), plan: null });
    });

    it('should include the effective status and resend availability in the invite', async () => {
      const world = createWorld({ invites: [inviteRow()] });

      const result = await statusOf(world);

      expect(result.invite).toMatchObject({
        id: 'invite-1',
        email: STORED_INVITE_EMAIL,
        status: PatientInviteStatus.PENDING,
        canResend: true,
        resendAvailableAt: null,
      });
    });

    it('should match the invite email case-insensitively against the account email', async () => {
      const world = createWorld({ users: [patientUser({ email: 'MARIA.SILVA@EXAMPLE.COM' })], invites: [inviteRow()] });

      const result = await statusOf(world);

      expect(result.status).toBe(PatientStatus.INVITED);
    });

    it('should answer declined with the declined invite as the invite list returns it', async () => {
      const world = createWorld({ invites: [inviteRow({ status: PatientInviteStatus.DECLINED })] });

      const result = await statusOf(world);

      expect(result).toEqual({ status: PatientStatus.DECLINED, invite: await listedInvite(world, 'invite-1'), plan: null });
      expect(result.invite.status).toBe(PatientInviteStatus.DECLINED);
    });

    it('should use the latest invite when an older one was declined', async () => {
      const world = createWorld({
        invites: [
          inviteRow({ id: 'invite-old', status: PatientInviteStatus.DECLINED, createdAt: new Date(NOW.getTime() - 5 * MS_PER_DAY) }),
          inviteRow({ id: 'invite-new', createdAt: new Date(NOW.getTime() - MS_PER_DAY) }),
        ],
      });

      const result = await statusOf(world);

      expect(result.status).toBe(PatientStatus.INVITED);
      expect(result.invite.id).toBe('invite-new');
    });

    it('should answer invited after the patient unlinked and was invited again', async () => {
      const world = createWorld({ links: [linkRow({ deletedAt: new Date(NOW.getTime() - 3 * MS_PER_DAY) })], invites: [inviteRow()] });

      const result = await statusOf(world);

      expect(result.status).toBe(PatientStatus.INVITED);
    });
  });

  describe('when nothing links or invites the patient', () => {
    it('should answer none for an existing account without link or invite', async () => {
      const world = createWorld();

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should answer none, without throwing, when the patient does not exist', async () => {
      const world = createWorld({ invites: [inviteRow()] });

      await expect(statusOf(world, UNKNOWN_PATIENT_ID)).resolves.toEqual(NOTHING);
    });

    it('should never expose the patient data', async () => {
      const world = createWorld();

      const result = await statusOf(world);

      expect(Object.keys(result).sort()).toEqual(['invite', 'plan', 'status']);
      expect(JSON.stringify(result)).not.toContain('Maria');
    });

    it('should answer none when the link was soft-deleted and no invite is open', async () => {
      const world = createWorld({
        links: [linkRow({ deletedAt: new Date(NOW.getTime() - MS_PER_DAY), status: PatientLinkStatus.INACTIVE })],
        invites: [inviteRow({ status: PatientInviteStatus.ACCEPTED, patientId: PATIENT_ID, acceptedAt: new Date(NOW.getTime() - 5 * MS_PER_DAY) })],
      });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should not report a plan of a former link', async () => {
      const world = createWorld({
        links: [linkRow({ deletedAt: new Date(NOW.getTime() - MS_PER_DAY), status: PatientLinkStatus.INACTIVE })],
        plans: [planRow({ status: PlanStatus.PUBLISHED, publishedAt: PUBLISHED_AT })],
      });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should answer none when the pending invite is past its expiry', async () => {
      const world = createWorld({ invites: [inviteRow({ expiresAt: new Date(NOW.getTime() - MS_PER_MINUTE) })] });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should answer none when the invite was marked expired', async () => {
      const world = createWorld({ invites: [inviteRow({ status: PatientInviteStatus.EXPIRED })] });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should answer none when the latest invite was revoked', async () => {
      const world = createWorld({
        invites: [
          inviteRow({ id: 'invite-old', status: PatientInviteStatus.DECLINED, createdAt: new Date(NOW.getTime() - 5 * MS_PER_DAY) }),
          inviteRow({ id: 'invite-new', status: PatientInviteStatus.REVOKED, revokedAt: new Date(NOW.getTime() - MS_PER_DAY), createdAt: new Date(NOW.getTime() - 2 * MS_PER_DAY) }),
        ],
      });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should ignore the invites another nutritionist sent to the patient', async () => {
      const world = createWorld({ invites: [inviteRow({ nutritionistId: OTHER_NUTRITIONIST_ID })] });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should ignore the invites sent to another email', async () => {
      const world = createWorld({ invites: [inviteRow({ email: 'someone.else@example.com' })] });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });

    it('should ignore the link another nutritionist has with the patient', async () => {
      const world = createWorld({ links: [linkRow({ nutritionistId: OTHER_NUTRITIONIST_ID })] });

      const result = await statusOf(world);

      expect(result).toEqual(NOTHING);
    });
  });
});
