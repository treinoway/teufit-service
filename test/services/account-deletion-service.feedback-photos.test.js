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
    trainerCollaboration: { findMany: vi.fn(async () => []), updateMany: vi.fn(), deleteMany: vi.fn() },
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

const USER_ID = 'user-1';
const USER_EMAIL = 'user1@example.com';
const AVATAR_KEY = 'avatars/xyz.png';
const PHOTO_KEYS = Object.freeze([
  `feedback-photos/${USER_ID}/request-1/left.jpg`,
  `feedback-photos/${USER_ID}/request-1/front.jpg`,
  `feedback-photos/${USER_ID}/request-2/front.jpg`,
]);

// Lets the fire-and-forget storage deletions settle
function flushBackgroundWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

// Storage keys the handler was asked to delete, in call order
function deletedKeys() {
  return s3BucketHandler.deleteFile.mock.calls.map(([{ key }]) => key);
}

// Position of the first call of a mock in the global call order
function firstCallOrder(mock) {
  return mock.mock.invocationCallOrder[0];
}

describe('account-deletion-service feedback photos', () => {
  let logger;

  beforeEach(() => {
    logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
    prisma.user.findUnique.mockResolvedValue({ id: USER_ID, email: USER_EMAIL, avatarUrl: null, deletedAt: null });
    prisma.trainer.findFirst.mockResolvedValue(null);
    prisma.nutritionist.findFirst.mockResolvedValue(null);
    prisma.studentFeedbackPhoto.findMany.mockResolvedValue(PHOTO_KEYS.map((fileKey) => ({ fileKey })));
    s3BucketHandler.deleteFile.mockResolvedValue(undefined);
  });

  it('deletes every feedback photo object of the student from storage', async () => {
    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(deletedKeys().sort()).toEqual([...PHOTO_KEYS].sort());
  });

  it('collects the photo keys of the requests of the deleted student only', async () => {
    await deleteOwnAccount(USER_ID, logger);

    expect(prisma.studentFeedbackPhoto.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ where: { request: { studentId: USER_ID } } }),
    );
  });

  it('collects the photo keys before the transaction removes the requests', async () => {
    await deleteOwnAccount(USER_ID, logger);

    expect(firstCallOrder(prisma.studentFeedbackPhoto.findMany)).toBeLessThan(firstCallOrder(prisma.$transaction));
    expect(firstCallOrder(prisma.studentFeedbackPhoto.findMany)).toBeLessThan(firstCallOrder(prisma.studentFeedbackRequest.deleteMany));
  });

  it('deletes the objects only after the transaction finished', async () => {
    let transactionDone = false;
    prisma.$transaction.mockImplementation(async (fn) => {
      await fn(prisma);
      await flushBackgroundWork();
      transactionDone = true;
    });
    s3BucketHandler.deleteFile.mockImplementation(async () => {
      expect(transactionDone).toBe(true);
    });

    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(s3BucketHandler.deleteFile).toHaveBeenCalledTimes(PHOTO_KEYS.length);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('deletes no object when the transaction fails', async () => {
    prisma.$transaction.mockRejectedValue(new TypeError('deadlock detected'));

    await expect(deleteOwnAccount(USER_ID, logger)).rejects.toThrow('deadlock detected');
    await flushBackgroundWork();

    expect(s3BucketHandler.deleteFile).not.toHaveBeenCalled();
  });

  it('deletes nothing from storage for a student without feedback photos', async () => {
    prisma.studentFeedbackPhoto.findMany.mockResolvedValue([]);

    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(s3BucketHandler.deleteFile).not.toHaveBeenCalled();
  });

  it('still deletes the avatar next to the photos', async () => {
    prisma.user.findUnique.mockResolvedValue({ id: USER_ID, email: USER_EMAIL, avatarUrl: AVATAR_KEY, deletedAt: null });

    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(deletedKeys().sort()).toEqual([AVATAR_KEY, ...PHOTO_KEYS].sort());
  });

  it('completes the deletion even when the storage refuses every photo', async () => {
    s3BucketHandler.deleteFile.mockRejectedValue(new TypeError('S3 unavailable'));

    await expect(deleteOwnAccount(USER_ID, logger)).resolves.toBeUndefined();
    await flushBackgroundWork();

    expect(prisma.user.update).toHaveBeenCalledTimes(1);
  });

  it('keeps deleting the other photos when one of them fails', async () => {
    s3BucketHandler.deleteFile.mockImplementation(async ({ key }) => {
      if (key === PHOTO_KEYS[0]) throw new TypeError('S3 unavailable');
    });

    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(deletedKeys().sort()).toEqual([...PHOTO_KEYS].sort());
  });

  it('logs a photo that could not be deleted through the given logger', async () => {
    s3BucketHandler.deleteFile.mockImplementation(async ({ key }) => {
      if (key === PHOTO_KEYS[0]) throw new TypeError('S3 unavailable');
    });

    await deleteOwnAccount(USER_ID, logger);
    await flushBackgroundWork();

    expect(logger.error).toHaveBeenCalledWith({ error: expect.any(Error) }, expect.any(String));
  });

  it('deletes no photo when the account cannot be deleted', async () => {
    prisma.trainer.findFirst.mockResolvedValue({ id: 'trainer-1' });

    await expect(deleteOwnAccount(USER_ID, logger)).rejects.toMatchObject({ httpStatus: 409 });
    await flushBackgroundWork();

    expect(s3BucketHandler.deleteFile).not.toHaveBeenCalled();
  });
});
