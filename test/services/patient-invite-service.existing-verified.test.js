import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendPatientInviteEmail: vi.fn(), sendExistingUserPatientInviteEmail: vi.fn() },
}));
vi.mock('../../src/services/email-verification-service.js', () => ({
  issueCodeRespectingLimits: vi.fn(),
  markVerificationSendFailed: vi.fn(),
  confirmVerificationCodeDelivered: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));
vi.mock('../../src/helpers/email-lookup.js', () => ({ findUserIdByEmailCaseInsensitive: vi.fn() }));

import emailHandler from '../../src/config/email-handler.js';
import { isUserEmailVerified, issueCodeRespectingLimits } from '../../src/services/email-verification-service.js';
import { findUserIdByEmailCaseInsensitive } from '../../src/helpers/email-lookup.js';
import { invitePatient } from '../../src/services/patient-invite-service.js';
import { PatientInviteStatus } from '../../src/constants/nutrition.js';
import { STUDENT_INVITE_TTL_MS as INVITE_TTL_MS } from '../../src/constants/student-invite.js';

const NUTRITIONIST_ID = 'nutri-1';
const NUTRITIONIST_USER_ID = 'nutri-user-1';
const NUTRITIONIST_FIRST_NAME = 'Ana';
const NUTRITIONIST_LAST_NAME = 'Nutri';
const NUTRITIONIST_NAME = `${NUTRITIONIST_FIRST_NAME} ${NUTRITIONIST_LAST_NAME}`;
const PATIENT_USER_ID = 'patient-user-1';
const PATIENT_EMAIL = 'aluno@example.com';

// Prisma mock where the patient account exists, is active and not linked yet.
function makePrisma() {
  const users = {
    [PATIENT_USER_ID]: { id: PATIENT_USER_ID, email: PATIENT_EMAIL, deletedAt: null },
    [NUTRITIONIST_USER_ID]: { id: NUTRITIONIST_USER_ID, firstName: NUTRITIONIST_FIRST_NAME, lastName: NUTRITIONIST_LAST_NAME, deletedAt: null },
  };
  return {
    user: { findUnique: vi.fn(async ({ where }) => users[where.id] ?? null) },
    patientInvite: {
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      create: vi.fn(async ({ data }) => ({
        id: 'invite-1',
        status: PatientInviteStatus.PENDING,
        patientId: null,
        lastSentAt: new Date(),
        sendCount: 1,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + INVITE_TTL_MS),
        ...data,
      })),
    },
    nutritionistPatient: { findUnique: vi.fn().mockResolvedValue(null) },
  };
}

// Invites the patient email as the trainer-nutritionist.
function invite(prisma, email = PATIENT_EMAIL) {
  return invitePatient(prisma, { nutritionistId: NUTRITIONIST_ID, nutritionistUserId: NUTRITIONIST_USER_ID, email });
}

describe('invitePatient (patient-invite-service) for an existing verified account', () => {
  let prisma;

  beforeEach(() => {
    prisma = makePrisma();
    findUserIdByEmailCaseInsensitive.mockResolvedValue(PATIENT_USER_ID);
    isUserEmailVerified.mockResolvedValue(true);
    issueCodeRespectingLimits.mockResolvedValue(null);
    emailHandler.sendPatientInviteEmail.mockResolvedValue({});
    emailHandler.sendExistingUserPatientInviteEmail.mockResolvedValue({});
  });

  it('should send the existing-user invite email to the patient with the nutritionist name', async () => {
    await invite(prisma, 'Aluno@Example.com');

    expect(emailHandler.sendExistingUserPatientInviteEmail).toHaveBeenCalledTimes(1);
    expect(emailHandler.sendExistingUserPatientInviteEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: PATIENT_EMAIL, nutritionistName: NUTRITIONIST_NAME }),
    );
  });

  it('should send the email without a verification code', async () => {
    await invite(prisma);

    const [[payload]] = emailHandler.sendExistingUserPatientInviteEmail.mock.calls;
    expect(payload.code ?? null).toBeNull();
    expect(issueCodeRespectingLimits).not.toHaveBeenCalled();
  });

  it('should not send the new-account invite email', async () => {
    await invite(prisma);

    expect(emailHandler.sendPatientInviteEmail).not.toHaveBeenCalled();
  });
});
