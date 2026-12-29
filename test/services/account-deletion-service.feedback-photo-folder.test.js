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
  default: { deleteFile: vi.fn(), deleteByPrefix: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { deleteOwnAccount } from '../../src/services/account-deletion-service.js';
import { STUDENT_FEEDBACK_PHOTO_KEY_PREFIX } from '../../src/constants/student-feedback.js';

const USER_ID = 'user-1';
const USER_EMAIL = 'user1@example.com';
const PHOTO_FOLDER = `${STUDENT_FEEDBACK_PHOTO_KEY_PREFIX}${USER_ID}/`;
const PARTIAL_DELETED_COUNT = 3;
const HTTP_CONFLICT = 409;
const deleteByPrefix = s3BucketHandler.deleteByPrefix;

// Lets the fire-and-forget storage deletions settle
function flushBackgroundWork() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('account-deletion-service feedback photo folder', () => {
  let logger;

  beforeEach(() => {
    logger = { error: vi.fn(), warn: vi.fn(), info: vi.fn() };
    s3BucketHandler.deleteByPrefix = deleteByPrefix;
    prisma.$transaction.mockImplementation(async (fn) => fn(prisma));
    prisma.user.findUnique.mockResolvedValue({ id: USER_ID, email: USER_EMAIL, avatarUrl: null, deletedAt: null });
    prisma.trainer.findFirst.mockResolvedValue(null);
    prisma.nutritionist.findFirst.mockResolvedValue(null);
    prisma.studentFeedbackPhoto.findMany.mockResolvedValue([]);
    s3BucketHandler.deleteFile.mockResolvedValue(undefined);
    deleteByPrefix.mockResolvedValue({ deletedCount: 0, failed: false });
  });

  describe('successful deletion', () => {
    it('should delete the photo folder of the student exactly once', async () => {
      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(deleteByPrefix).toHaveBeenCalledExactlyOnceWith(PHOTO_FOLDER);
    });

    it('should delete the folder even when the student has no photo row', async () => {
      prisma.studentFeedbackPhoto.findMany.mockResolvedValue([]);

      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(deleteByPrefix).toHaveBeenCalledTimes(1);
      expect(s3BucketHandler.deleteFile).not.toHaveBeenCalled();
    });

    it('should delete the folder only after the transaction finished', async () => {
      let transactionDone = false;
      prisma.$transaction.mockImplementation(async (fn) => {
        await fn(prisma);
        await flushBackgroundWork();
        transactionDone = true;
      });
      const transactionStateAtCall = [];
      deleteByPrefix.mockImplementation(async () => {
        transactionStateAtCall.push(transactionDone);
        return { deletedCount: 0, failed: false };
      });

      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(transactionStateAtCall).toEqual([true]);
    });

    it('should log nothing when the folder was deleted without failure', async () => {
      deleteByPrefix.mockResolvedValue({ deletedCount: PARTIAL_DELETED_COUNT, failed: false });

      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe('deletion that does not happen', () => {
    it('should not delete the folder when the transaction fails', async () => {
      prisma.$transaction.mockRejectedValue(new TypeError('deadlock detected'));

      await expect(deleteOwnAccount(USER_ID, logger)).rejects.toThrow('deadlock detected');
      await flushBackgroundWork();

      expect(deleteByPrefix).not.toHaveBeenCalled();
    });

    it.each([
      ['trainer', () => prisma.trainer.findFirst.mockResolvedValue({ id: 'trainer-1' })],
      ['nutritionist', () => prisma.nutritionist.findFirst.mockResolvedValue({ id: 'nutritionist-1' })],
    ])('should not delete the folder when the deletion is refused for an active %s', async (_profile, arrangeProfile) => {
      arrangeProfile();

      await expect(deleteOwnAccount(USER_ID, logger)).rejects.toMatchObject({
        httpStatus: HTTP_CONFLICT,
        messageCode: 'account.deletion.professionalUnsupported',
      });
      await flushBackgroundWork();

      expect(deleteByPrefix).not.toHaveBeenCalled();
    });
  });

  describe('storage failures', () => {
    it('should log a failed outcome through the given logger with the prefix and the count', async () => {
      deleteByPrefix.mockResolvedValue({ deletedCount: PARTIAL_DELETED_COUNT, failed: true });

      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        { prefix: PHOTO_FOLDER, deletedCount: PARTIAL_DELETED_COUNT },
        expect.any(String),
      );
    });

    it('should still complete the account deletion when the outcome is failed', async () => {
      deleteByPrefix.mockResolvedValue({ deletedCount: 0, failed: true });

      await expect(deleteOwnAccount(USER_ID, logger)).resolves.toBeUndefined();
      await flushBackgroundWork();

      expect(prisma.user.update).toHaveBeenCalledTimes(1);
    });

    it('should log a rejection through the given logger', async () => {
      const storageError = new TypeError('S3 unavailable');
      deleteByPrefix.mockRejectedValue(storageError);

      await deleteOwnAccount(USER_ID, logger);
      await flushBackgroundWork();

      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ error: storageError }, expect.any(String));
    });

    it('should still complete the account deletion when the folder deletion rejects', async () => {
      deleteByPrefix.mockRejectedValue(new TypeError('S3 unavailable'));

      await expect(deleteOwnAccount(USER_ID, logger)).resolves.toBeUndefined();
      await flushBackgroundWork();

      expect(prisma.user.update).toHaveBeenCalledTimes(1);
    });

    it('should log and still complete when the handler throws synchronously', async () => {
      const storageError = new TypeError('invalid prefix');
      deleteByPrefix.mockImplementation(() => {
        throw storageError;
      });

      await expect(deleteOwnAccount(USER_ID, logger)).resolves.toBeUndefined();
      await flushBackgroundWork();

      expect(logger.error).toHaveBeenCalledExactlyOnceWith({ error: storageError }, expect.any(String));
    });
  });

  describe('storage handler without deleteByPrefix', () => {
    it('should complete the account deletion and log nothing', async () => {
      delete s3BucketHandler.deleteByPrefix;

      await expect(deleteOwnAccount(USER_ID, logger)).resolves.toBeUndefined();
      await flushBackgroundWork();

      expect(prisma.user.update).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
    });
  });
});
