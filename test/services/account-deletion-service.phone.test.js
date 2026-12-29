import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    trainer: { findFirst: vi.fn() },
    nutritionist: { findFirst: vi.fn() },
    account: { deleteMany: vi.fn() },
    refreshToken: { deleteMany: vi.fn() },
    passwordResetToken: { deleteMany: vi.fn() },
    address: { deleteMany: vi.fn() },
    socialNetwork: { deleteMany: vi.fn() },
    userHealthDetail: { deleteMany: vi.fn() },
    userPreferences: { deleteMany: vi.fn() },
    patientMetabolicProfile: { deleteMany: vi.fn() },
    workoutSession: { deleteMany: vi.fn() },
    anamnesisResponse: { deleteMany: vi.fn() },
    studentAnamnesis: { deleteMany: vi.fn() },
    studentFeedbackRequest: { deleteMany: vi.fn() },
    studentFeedbackPhoto: { findMany: vi.fn() },
    aiConversation: { deleteMany: vi.fn() },
    pointTransaction: { deleteMany: vi.fn() },
    pointBalance: { deleteMany: vi.fn() },
    challengeParticipant: { deleteMany: vi.fn() },
    trainerStudent: { deleteMany: vi.fn() },
    nutritionistPatient: { deleteMany: vi.fn() },
    waterLog: { deleteMany: vi.fn() },
    dietProtocol: { deleteMany: vi.fn() },
    patientInvite: { deleteMany: vi.fn() },
    studentInvite: { deleteMany: vi.fn() },
    aiInteractionLog: { updateMany: vi.fn() },
    trainerInvite: { deleteMany: vi.fn() },
    trainerCollaboration: { findMany: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
    collaboratorActivity: { createMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));

vi.mock('../../src/config/s3-bucket-handler.js', () => ({
  default: { deleteFile: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { deleteOwnAccount } from '../../src/services/account-deletion-service.js';

const USER_ID = 'student-1';
const USER_EMAIL = 'student1@example.com';

describe('account-deletion-service: deleteOwnAccount erases the phone', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.$transaction.mockImplementation(async (work) => work(prisma));
    prisma.user.findUnique.mockResolvedValue({ id: USER_ID, email: USER_EMAIL, avatarUrl: null, deletedAt: null });
    prisma.trainer.findFirst.mockResolvedValue(null);
    prisma.nutritionist.findFirst.mockResolvedValue(null);
    prisma.studentFeedbackPhoto.findMany.mockResolvedValue([]);
    prisma.trainerCollaboration.findMany.mockResolvedValue([]);
    s3BucketHandler.deleteFile.mockResolvedValue(undefined);
  });

  it('should set users.phone to null when anonymizing the user', async () => {
    await deleteOwnAccount(USER_ID);

    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    const [{ where, data }] = prisma.user.update.mock.calls[0];
    expect(where).toEqual({ id: USER_ID });
    expect(data).toHaveProperty('phone', null);
  });

  it('should erase the phone in the same anonymizing write that sets deletedAt', async () => {
    await deleteOwnAccount(USER_ID);

    const [{ data }] = prisma.user.update.mock.calls[0];
    expect(data).toMatchObject({ phone: null, deletedAt: expect.any(Date) });
  });
});
