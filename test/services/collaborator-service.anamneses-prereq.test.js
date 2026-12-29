import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inviteCollaborator, updateCollaboratorPermissions } from '../../src/services/collaborator-service.js';
import { CollaborationStatus, CollaboratorArea, CollaboratorLevel } from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  OWNER_USER_ID,
  NEW_EMAIL,
  allEditPermissions,
  collaborationRow,
  createEmailSender,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, ACTIVE } = CollaborationStatus;
const { STUDENTS, LIBRARY, ANAMNESES, AI } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const VALIDATION_FAILED = { httpStatus: 400, error: 'VALIDATION_ERROR', messageCode: 'validation.failed' };
const AI_FIELD = 'permissions.ai';
const COLLABORATION = 'trainerCollaboration';
const ACTIVITY = 'collaboratorActivity';

const AI_WITHOUT_ANAMNESES = Object.freeze({ [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: NONE });
const AI_WITH_ANAMNESES_LEVELS = Object.freeze([
  ['view', { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: VIEW }],
  ['edit', { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: EDIT }],
]);

// Runs `work` and answers the error it rejected with (or null when it resolved).
async function rejectionOf(work) {
  try {
    await work();
    return null;
  } catch (error) {
    return error;
  }
}

// Asserts a 400 validation.failed whose details name the field permissions.ai.
function expectAiValidationError(error) {
  expect(error).toMatchObject(VALIDATION_FAILED);
  expect(error.details).toEqual(expect.arrayContaining([expect.objectContaining({ field: AI_FIELD })]));
}

describe('collaborator-service: ai: edit also requires anamneses at least view (iArnold reads the anamnesis answers)', () => {
  let emailSender;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    emailSender = createEmailSender();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('inviteCollaborator', () => {
    const invite = (world, permissions) =>
      inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email: NEW_EMAIL, permissions }, { emailSender });

    it('should answer 400 validation.failed (field permissions.ai) with students and library on edit but anamneses none', async () => {
      const world = seedCollaboratorWorld();

      expectAiValidationError(await rejectionOf(() => invite(world, AI_WITHOUT_ANAMNESES)));
    });

    it('should answer the same 400 when anamneses is left out (defaults to none)', async () => {
      const world = seedCollaboratorWorld();

      expectAiValidationError(await rejectionOf(() => invite(world, { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT })));
    });

    it('should store nothing, send no email and log no activity when refused', async () => {
      const world = seedCollaboratorWorld();

      await rejectionOf(() => invite(world, AI_WITHOUT_ANAMNESES));

      expect(world.rows(COLLABORATION)).toEqual([]);
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
      expect(world.rows(ACTIVITY)).toEqual([]);
    });

    it.each(AI_WITH_ANAMNESES_LEVELS)('should accept ai: edit with anamneses on %s', async (_label, permissions) => {
      const world = seedCollaboratorWorld();

      const created = await invite(world, permissions);

      expect(created).toMatchObject({ status: PENDING, permissions: permissionsWith(permissions) });
    });

    it('should keep accepting anamneses none while ai is none', async () => {
      const world = seedCollaboratorWorld();

      const created = await invite(world, { [AI]: NONE, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: NONE });

      expect(created.permissions).toEqual(permissionsWith({ [STUDENTS]: EDIT, [LIBRARY]: EDIT }));
    });
  });

  describe('updateCollaboratorPermissions', () => {
    const storedPermissions = permissionsWith({ [STUDENTS]: VIEW });
    const seedOne = (status = ACTIVE, permissions = storedPermissions) =>
      seedCollaboratorWorld({ collaborations: [collaborationRow({ status, permissions, expiresAt: new Date(NOW.getTime() + HOUR_MS) })] });
    const update = (world, permissions) =>
      updateCollaboratorPermissions(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: world.rows(COLLABORATION)[0].id, permissions });

    it.each([ACTIVE, PENDING])(
      'should answer 400 validation.failed (field permissions.ai) for a %s collaboration and keep the stored permissions',
      async (status) => {
        const world = seedOne(status);

        expectAiValidationError(await rejectionOf(() => update(world, AI_WITHOUT_ANAMNESES)));
        expect(world.rows(COLLABORATION)[0].permissions).toEqual(storedPermissions);
        expect(world.rows(ACTIVITY)).toEqual([]);
      },
    );

    it('should refuse lowering anamneses to none while ai stays on edit', async () => {
      const world = seedOne(ACTIVE, allEditPermissions());

      const error = await rejectionOf(() => update(world, { ...allEditPermissions(), [ANAMNESES]: NONE }));

      expectAiValidationError(error);
      expect(world.rows(COLLABORATION)[0].permissions).toEqual(allEditPermissions());
    });

    it.each(AI_WITH_ANAMNESES_LEVELS)('should accept ai: edit with anamneses on %s', async (_label, permissions) => {
      const world = seedOne();

      const updated = await update(world, permissions);

      expect(updated.permissions).toEqual(permissionsWith(permissions));
    });
  });
});
