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
const VALIDATION_FAILED = { httpStatus: 400, messageCode: 'validation.failed' };
const AI_FIELD = /(^|\.)ai$/;
const COLLABORATION = 'trainerCollaboration';
const ACTIVITY = 'collaboratorActivity';

// Permission maps with ai: edit where students or library is below edit (refused by the ai-requires-edit rule).
const AI_EDIT_WITHOUT_BOTH_EDITS = Object.freeze([
  ['ai alone', { [AI]: EDIT }],
  ['students view, library edit', { [AI]: EDIT, [STUDENTS]: VIEW, [LIBRARY]: EDIT, [ANAMNESES]: VIEW }],
  ['students edit, library view', { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: VIEW, [ANAMNESES]: VIEW }],
  ['students edit, library none', { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: NONE, [ANAMNESES]: VIEW }],
  ['students none, library edit', { [AI]: EDIT, [STUDENTS]: NONE, [LIBRARY]: EDIT, [ANAMNESES]: VIEW }],
]);
const AI_WITH_BOTH_EDITS = { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: VIEW };

// Asserts a 400 validation.failed whose details name the ai area.
function expectAiValidationError(error) {
  expect(error).toMatchObject(VALIDATION_FAILED);
  expect(error.details).toEqual(expect.arrayContaining([expect.objectContaining({ field: expect.stringMatching(AI_FIELD) })]));
}

// Runs `work` and answers the error it rejected with (or null when it resolved).
async function rejectionOf(work) {
  try {
    await work();
    return null;
  } catch (error) {
    return error;
  }
}

describe('collaborator-service: ai: edit requires students: edit and library: edit', () => {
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

    it.each(AI_EDIT_WITHOUT_BOTH_EDITS)('should answer 400 validation.failed naming ai for %s', async (_label, permissions) => {
      const world = seedCollaboratorWorld();

      expectAiValidationError(await rejectionOf(() => invite(world, permissions)));
    });

    it.each(AI_EDIT_WITHOUT_BOTH_EDITS)('should store nothing, send no email and log no activity for %s', async (_label, permissions) => {
      const world = seedCollaboratorWorld();

      await rejectionOf(() => invite(world, permissions));

      expect(world.rows(COLLABORATION)).toEqual([]);
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
      expect(world.rows(ACTIVITY)).toEqual([]);
    });

    it('should accept ai: edit with students: edit and library: edit', async () => {
      const world = seedCollaboratorWorld();

      const created = await invite(world, AI_WITH_BOTH_EDITS);

      expect(created).toMatchObject({ status: PENDING, permissions: permissionsWith(AI_WITH_BOTH_EDITS) });
    });

    it('should accept every area on edit', async () => {
      const world = seedCollaboratorWorld();

      const created = await invite(world, allEditPermissions());

      expect(created.permissions).toEqual(allEditPermissions());
    });

    it('should keep accepting ai: none with students and library below edit', async () => {
      const world = seedCollaboratorWorld();

      const created = await invite(world, { [AI]: NONE, [STUDENTS]: VIEW });

      expect(created.permissions).toEqual(permissionsWith({ [STUDENTS]: VIEW }));
    });
  });

  describe('updateCollaboratorPermissions', () => {
    const storedPermissions = permissionsWith({ [STUDENTS]: VIEW });
    const seedOne = (status = ACTIVE, permissions = storedPermissions) =>
      seedCollaboratorWorld({ collaborations: [collaborationRow({ status, permissions, expiresAt: new Date(NOW.getTime() + HOUR_MS) })] });
    const update = (world, permissions) =>
      updateCollaboratorPermissions(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: world.rows(COLLABORATION)[0].id, permissions });

    it.each(AI_EDIT_WITHOUT_BOTH_EDITS)('should answer 400 validation.failed naming ai for %s', async (_label, permissions) => {
      const world = seedOne();

      expectAiValidationError(await rejectionOf(() => update(world, permissions)));
    });

    it.each([ACTIVE, PENDING])('should keep the stored permissions of a %s collaboration and log no activity when refused', async (status) => {
      const world = seedOne(status);

      await rejectionOf(() => update(world, { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: VIEW, [ANAMNESES]: VIEW }));

      expect(world.rows(COLLABORATION)[0].permissions).toEqual(storedPermissions);
      expect(world.rows(ACTIVITY)).toEqual([]);
    });

    it('should refuse lowering students to view while ai stays on edit', async () => {
      const world = seedOne(ACTIVE, allEditPermissions());

      const error = await rejectionOf(() => update(world, { ...allEditPermissions(), [STUDENTS]: VIEW }));

      expectAiValidationError(error);
      expect(world.rows(COLLABORATION)[0].permissions).toEqual(allEditPermissions());
    });

    it('should accept ai: edit with students: edit and library: edit', async () => {
      const world = seedOne();

      const updated = await update(world, AI_WITH_BOTH_EDITS);

      expect(updated.permissions).toEqual(permissionsWith(AI_WITH_BOTH_EDITS));
    });
  });
});
