import { prisma } from '../db.js';
import s3BucketHandler from '../config/s3-bucket-handler.js';
import { isS3Key } from './avatar-service.js';
import { buildStudentPhotoKeyPrefix } from '../helpers/student-feedback-photo.js';
import { ForbiddenAppError, NotFoundAppError, ConflictAppError } from '../errors/app-error.js';
import { normalizeCollaboratorEmail } from '../helpers/collaborator-invite.js';
import { CollaborationStatus, CollaboratorActivityEvent, CollaboratorActivityKind } from '../constants/collaborator.js';

const DELETION_TRANSACTION_OPTIONS = { timeout: 30_000, maxWait: 10_000 };

// Storage keys of every feedback photo of the student, read while the requests that own them still exist
async function findFeedbackPhotoKeys(userId) {
  const photos = await prisma.studentFeedbackPhoto.findMany({ where: { request: { studentId: userId } }, select: { fileKey: true } });
  return photos.map((photo) => photo.fileKey);
}

// Deletes the feedback photo objects of a deleted account in the background; a failure is logged and never stops the others
function deleteFeedbackPhotoObjects(photoKeys, logger) {
  for (const key of photoKeys) {
    s3BucketHandler.deleteFile({ key }).catch((error) => {
      logger.error({ error }, 'Failed to delete feedback photo of deleted account (non-critical)');
    });
  }
}

// Deletes in the background every object left under the photo folder of a deleted account (never attached, or orphaned by a failed delete); a failure is only logged
function deleteFeedbackPhotoFolder(userId, logger) {
  // why: the unit tests of this module replace the storage singleton with a mock that may expose deleteFile only
  if (typeof s3BucketHandler.deleteByPrefix !== 'function') return;

  const prefix = buildStudentPhotoKeyPrefix(userId);
  Promise.resolve()
    .then(() => s3BucketHandler.deleteByPrefix(prefix))
    .then((outcome) => {
      if (outcome?.failed) {
        logger.error({ prefix, deletedCount: outcome.deletedCount }, 'Failed to delete every feedback photo left in storage of deleted account (non-critical)');
      }
    })
    .catch((error) => {
      logger.error({ error }, 'Failed to delete the feedback photo folder of deleted account (non-critical)');
    });
}

// Ends the deleted user's ACTIVE collaborations as LEFT (freeing the owners' seats), with a "left" membership event each
async function leaveActiveCollaborations(tx, userId, now) {
  const collaborations = await tx.trainerCollaboration.findMany({
    where: { collaboratorUserId: userId, status: CollaborationStatus.ACTIVE },
    select: { id: true, ownerTrainerId: true },
  });
  if (collaborations.length === 0) return;
  await tx.trainerCollaboration.updateMany({
    where: { id: { in: collaborations.map((collaboration) => collaboration.id) }, status: CollaborationStatus.ACTIVE },
    data: { status: CollaborationStatus.LEFT, endedAt: now },
  });
  await tx.collaboratorActivity.createMany({
    data: collaborations.map((collaboration) => ({
      collaborationId: collaboration.id,
      ownerTrainerId: collaboration.ownerTrainerId,
      actorUserId: userId,
      kind: CollaboratorActivityKind.MEMBERSHIP,
      event: CollaboratorActivityEvent.LEFT,
    })),
  });
}

// Deletes the pending and expired collaborator invites addressed to the deleted user's email (stored lowercase, so an exact match)
async function deletePendingCollaborationInvites(tx, email) {
  const normalizedEmail = normalizeCollaboratorEmail(email);
  if (!normalizedEmail) return;
  await tx.trainerCollaboration.deleteMany({
    where: {
      email: normalizedEmail,
      status: { in: [CollaborationStatus.PENDING, CollaborationStatus.EXPIRED] },
    },
  });
}

export async function deleteOwnAccount(userId, logger = console) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, email: true, avatarUrl: true, deletedAt: true },
  });

  if (!user) {
    throw new NotFoundAppError({
      error: 'USER_NOT_FOUND',
      message: 'User not found',
      messageCode: 'resource.notFound',
    });
  }

  if (user.deletedAt) {
    throw new ForbiddenAppError({
      error: 'USER_DELETED',
      message: 'User account is already deleted',
      messageCode: 'auth.user.deleted',
    });
  }

  const [activeTrainerProfile, activeNutritionistProfile] = await Promise.all([
    prisma.trainer.findFirst({ where: { userId, deletedAt: null }, select: { id: true } }),
    prisma.nutritionist.findFirst({ where: { userId, deletedAt: null }, select: { id: true } }),
  ]);

  if (activeTrainerProfile || activeNutritionistProfile) {
    throw new ConflictAppError({
      error: 'PROFESSIONAL_ACCOUNT_DELETION_UNSUPPORTED',
      message: 'Self-service deletion is not yet available for trainer or nutritionist accounts. Please contact support to close a professional account.',
      messageCode: 'account.deletion.professionalUnsupported',
    });
  }

  const feedbackPhotoKeys = await findFeedbackPhotoKeys(userId);
  const deletedAt = new Date();

  await prisma.$transaction(async (tx) => {
    await tx.account.deleteMany({ where: { userId } });

    await tx.refreshToken.deleteMany({ where: { userId } });
    await tx.passwordResetToken.deleteMany({ where: { userId } });

    await tx.address.deleteMany({ where: { userId } });
    await tx.socialNetwork.deleteMany({ where: { userId } });
    await tx.userHealthDetail.deleteMany({ where: { userId } });
    await tx.userPreferences.deleteMany({ where: { userId } });
    await tx.patientMetabolicProfile.deleteMany({ where: { patientId: userId } });

    await tx.workoutSession.deleteMany({ where: { userId } });

    await tx.anamnesisResponse.deleteMany({ where: { studentId: userId } });
    await tx.studentAnamnesis.deleteMany({ where: { studentId: userId } });
    await tx.studentFeedbackRequest.deleteMany({ where: { studentId: userId } });

    await tx.aiConversation.deleteMany({ where: { userId } });

    await tx.pointTransaction.deleteMany({ where: { studentId: userId } });
    await tx.pointBalance.deleteMany({ where: { studentId: userId } });
    await tx.challengeParticipant.deleteMany({ where: { studentId: userId } });

    await tx.trainerStudent.deleteMany({ where: { studentId: userId } });
    await tx.nutritionistPatient.deleteMany({ where: { patientId: userId } });
    await tx.waterLog.deleteMany({ where: { patientId: userId } });
    await tx.dietProtocol.deleteMany({ where: { assigneeId: userId } });
    await tx.patientInvite.deleteMany({
      where: user.email ? { OR: [{ patientId: userId }, { email: user.email.trim().toLowerCase() }] } : { patientId: userId },
    });

    await tx.studentInvite.deleteMany({
      where: user.email ? { OR: [{ studentId: userId }, { email: user.email.trim().toLowerCase() }] } : { studentId: userId },
    });

    await tx.aiInteractionLog.updateMany({
      where: { studentId: userId },
      data: { studentId: null, userMessage: null, responseText: null },
    });

    // TrainerInvite.email is always written lowercase (the only write path
    // normalizes it — see normalizeEmail/createInvite in
    // trainer-invite-service.js), so a plain lowercase equality match is
    // correct here and avoids ILIKE's wildcard risk: with
    // `mode: 'insensitive'` (which compiles to ILIKE), a `user.email`
    // containing `_`/`%` could match and delete a DIFFERENT person's invite.
    await tx.trainerInvite.deleteMany({
      where: user.email
        ? { OR: [{ userId }, { email: user.email.trim().toLowerCase() }] }
        : { userId },
    });

    await leaveActiveCollaborations(tx, userId, deletedAt);
    await deletePendingCollaborationInvites(tx, user.email);

    await tx.user.update({
      where: { id: userId },
      data: {
        email: null,
        username: null,
        passwordHash: null,
        firstName: null,
        lastName: null,
        gender: null,
        birthDate: null,
        avatarUrl: null,
        phone: null,
        deletedAt,
      },
    });
  }, DELETION_TRANSACTION_OPTIONS);

  if (isS3Key(user.avatarUrl)) {
    s3BucketHandler.deleteFile({ key: user.avatarUrl }).catch((error) => {
      logger.error({ error }, 'Failed to delete avatar of deleted account (non-critical)');
    });
  }

  deleteFeedbackPhotoObjects(feedbackPhotoKeys, logger);
  deleteFeedbackPhotoFolder(userId, logger);
}
