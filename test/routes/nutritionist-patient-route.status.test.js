import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { nutritionist: { findFirst: vi.fn() } } }));
vi.mock('../../src/services/nutritionist-patient-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getPatientStatus: vi.fn(),
}));

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PatientInviteStatus, PatientStatus, PlanStatus, NutritionErrorCode, NutritionMessageCode } from '../../src/constants/nutrition.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import { getPatientStatus } from '../../src/services/nutritionist-patient-service.js';

const HOOK_TIMEOUT_MS = 60_000;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const USER_EMAIL = 'nutri@example.com';
const NUTRITIONIST_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const PATIENT_ID = '3b1f8a52-4c9e-4d7a-8a55-1f2e3d4c5b6a';
const INVITE_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const PLAN_ID = '2f3e4d5c-6b7a-4980-a1b2-c3d4e5f6a7b8';
const PATIENT_EMAIL = 'patient@example.com';
const INVALID_PATIENT_ID = 'not-a-uuid';
const CREATED_AT = new Date('2026-12-01T10:00:00.000Z');
const LAST_SENT_AT = new Date('2026-12-02T11:00:00.000Z');
const EXPIRES_AT = new Date('2026-12-31T10:00:00.000Z');
const RESEND_AVAILABLE_AT = new Date('2026-12-02T12:00:00.000Z');
const PUBLISHED_AT = '2026-12-03T09:00:00.000Z';
const SEND_COUNT = 2;
const NONE_STATUS = { status: PatientStatus.NONE, invite: null, plan: null };
const NON_NUTRITIONIST_ROLES = [
  ['no role', []],
  ['the trainer role', [Roles.TRAINER]],
];

// Builds the invite row the service returns (Date columns, as Prisma reads them).
function inviteRow(overrides = {}) {
  return {
    id: INVITE_ID,
    email: PATIENT_EMAIL,
    status: PatientInviteStatus.PENDING,
    expiresAt: EXPIRES_AT,
    lastSentAt: LAST_SENT_AT,
    sendCount: SEND_COUNT,
    createdAt: CREATED_AT,
    canResend: false,
    resendAvailableAt: RESEND_AVAILABLE_AT,
    ...overrides,
  };
}

describe('GET /nutritionist/patients/:patientId/status (nutritionist-patient-route.js)', () => {
  let app;

  const tokenFor = (roles) => app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles, status: UserStatus.ACTIVE });
  const auth = (roles = [Roles.NUTRITIONIST]) => ({ authorization: `Bearer ${tokenFor(roles)}` });
  const statusUrl = (patientId = PATIENT_ID) => `/nutritionist/patients/${patientId}/status`;
  const getStatus = (options = {}) => app.inject({ method: 'GET', url: statusUrl(), headers: auth(), ...options });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (app) await app.close();
  }, HOOK_TIMEOUT_MS);

  beforeEach(() => {
    prisma.nutritionist.findFirst.mockResolvedValue({ id: NUTRITIONIST_ID });
    getPatientStatus.mockResolvedValue({ ...NONE_STATUS });
  });

  describe('access control', () => {
    it('should answer 401 without a token and not reach the service', async () => {
      const res = await getStatus({ headers: {} });

      expect(res.statusCode).toBe(401);
      expect(getPatientStatus).not.toHaveBeenCalled();
    });

    it.each(NON_NUTRITIONIST_ROLES)('should answer 403 for an authenticated user with %s', async (_label, roles) => {
      const res = await getStatus({ headers: auth(roles) });

      expect(res.statusCode).toBe(403);
      expect(getPatientStatus).not.toHaveBeenCalled();
    });

    it('should answer 409 NUTRITIONIST_PROFILE_MISSING when the nutritionist has no profile row', async () => {
      prisma.nutritionist.findFirst.mockResolvedValue(null);

      const res = await getStatus();

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({
        error: NutritionErrorCode.NUTRITIONIST_PROFILE_MISSING,
        messageCode: NutritionMessageCode.NUTRITIONIST_PROFILE_MISSING,
        message: expect.any(String),
      });
      expect(getPatientStatus).not.toHaveBeenCalled();
    });
  });

  describe('validation', () => {
    it('should answer 400 VALIDATION_ERROR for a patientId that is not a uuid, without reaching the service', async () => {
      const res = await getStatus({ url: statusUrl(INVALID_PATIENT_ID) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expect(getPatientStatus).not.toHaveBeenCalled();
    });
  });

  describe('success', () => {
    it('should ask the service with the resolved nutritionist id and the patient id', async () => {
      await getStatus();

      expect(getPatientStatus).toHaveBeenCalledTimes(1);
      expect(getPatientStatus).toHaveBeenCalledWith(prisma, { nutritionistId: NUTRITIONIST_ID, patientId: PATIENT_ID });
    });

    it('should answer 200 with status none and null invite and plan', async () => {
      const res = await getStatus();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(NONE_STATUS);
    });

    it('should answer 200 linked with the plan summary and a null invite', async () => {
      const plan = { id: PLAN_ID, status: PlanStatus.PUBLISHED, publishedAt: PUBLISHED_AT, hasUnpublishedChanges: true };
      getPatientStatus.mockResolvedValue({ status: PatientStatus.LINKED, invite: null, plan });

      const res = await getStatus();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: PatientStatus.LINKED, invite: null, plan });
    });

    it('should answer linked with a null plan when the patient has no plan yet', async () => {
      getPatientStatus.mockResolvedValue({ status: PatientStatus.LINKED, invite: null, plan: null });

      const res = await getStatus();

      expect(res.json()).toEqual({ status: PatientStatus.LINKED, invite: null, plan: null });
    });

    it('should serialise a pending invite with ISO dates, canResend, resendAvailableAt and the status label', async () => {
      getPatientStatus.mockResolvedValue({ status: PatientStatus.INVITED, invite: inviteRow(), plan: null });

      const res = await getStatus();

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        status: PatientStatus.INVITED,
        plan: null,
        invite: {
          id: INVITE_ID,
          email: PATIENT_EMAIL,
          status: PatientInviteStatus.PENDING,
          statusLabel: ptBR.categorical.inviteStatus[PatientInviteStatus.PENDING],
          expiresAt: EXPIRES_AT.toISOString(),
          lastSentAt: LAST_SENT_AT.toISOString(),
          sendCount: SEND_COUNT,
          createdAt: CREATED_AT.toISOString(),
          canResend: false,
          resendAvailableAt: RESEND_AVAILABLE_AT.toISOString(),
        },
      });
    });

    it('should serialise a resendable declined invite with canResend true and a null resendAvailableAt', async () => {
      const invite = inviteRow({ status: PatientInviteStatus.DECLINED, canResend: true, resendAvailableAt: null });
      getPatientStatus.mockResolvedValue({ status: PatientStatus.DECLINED, invite, plan: null });

      const res = await getStatus();

      expect(res.json()).toMatchObject({
        status: PatientStatus.DECLINED,
        invite: { status: PatientInviteStatus.DECLINED, canResend: true, resendAvailableAt: null },
        plan: null,
      });
    });

    it('should not leak fields the response schema does not declare', async () => {
      const plan = { id: PLAN_ID, status: PlanStatus.DRAFT, publishedAt: null, hasUnpublishedChanges: false, assigneeId: PATIENT_ID };
      getPatientStatus.mockResolvedValue({ status: PatientStatus.LINKED, invite: null, plan, patient: { email: PATIENT_EMAIL } });

      const res = await getStatus();

      expect(res.json()).toEqual({
        status: PatientStatus.LINKED,
        invite: null,
        plan: { id: PLAN_ID, status: PlanStatus.DRAFT, publishedAt: null, hasUnpublishedChanges: false },
      });
    });
  });
});
