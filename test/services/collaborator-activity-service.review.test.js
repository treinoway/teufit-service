import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@sentry/node', async (importOriginal) => ({ ...(await importOriginal()), captureException: vi.fn() }));

import * as Sentry from '@sentry/node';
import { listCollaboratorActivity } from '../../src/services/collaborator-activity-service.js';
import {
  inviteCollaborator,
  updateCollaboratorPermissions,
  removeCollaborator,
} from '../../src/services/collaborator-service.js';
import {
  acceptCollaboratorInvite,
  acceptCollaboratorInviteByToken,
  declineCollaboratorInvite,
  leaveCollaboration,
} from '../../src/services/collaborator-invite-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  STUDENT_ID,
  STUDENT_NAME,
  NEW_EMAIL,
  collaborationRow,
  createEmailSender,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, ACTIVE, REVOKED, REMOVED, LEFT, DECLINED } = CollaborationStatus;
const { STUDENTS } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const PT_BR = 'pt-BR';
const ACTIVITY = 'collaboratorActivity';
const SIMULATED_FAILURE = /simulated write failure on collaboratorActivity/;
const STUDENTS_VIEW = permissionsWith({ [STUDENTS]: VIEW });

// Builds an action activity row of the collaboration that names `studentId`.
function actionRowFor(collaborationId, studentId, minutesAgo) {
  return {
    collaborationId,
    ownerTrainerId: OWNER_TRAINER_ID,
    actorUserId: COLLABORATOR_USER_ID,
    kind: CollaboratorActivityKind.ACTION,
    area: STUDENTS,
    verb: CollaboratorActivityVerb.UPDATE,
    routePattern: '/trainer/students/:studentId',
    params: { studentId },
    studentId,
    statusCode: 200,
    createdAt: new Date(NOW.getTime() - minutesAgo * MINUTE_MS),
  };
}

/**
 * Seeds an active collaboration of the owner with one action row per student id, and the given trainer-student links.
 * @param {string[]} studentIds - one action row each, newest first
 * @param {object[]} links - TrainerStudent rows
 */
function seedActivityNaming(studentIds, links) {
  const world = seedCollaboratorWorld({ collaborations: [collaborationRow()], extra: { trainerStudent: links } });
  const [{ id }] = world.rows('trainerCollaboration');
  studentIds.forEach((studentId, index) => world.insert(ACTIVITY, actionRowFor(id, studentId, index + 1)));
  return { world, collaborationId: id };
}

// Asserts the membership log failure reached Sentry once, with the insert error.
function expectReportedToSentry() {
  expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  expect(Sentry.captureException.mock.calls[0][0]).toEqual(expect.objectContaining({ message: expect.stringMatching(SIMULATED_FAILURE) }));
}

describe('collaborator-activity-service review findings', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("listCollaboratorActivity resolves studentName only for the owner's students", () => {
    const list = (world, collaborationId) =>
      listCollaboratorActivity(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId, language: PT_BR });
    const nameOf = (items, studentId) => items.find((item) => item.studentId === studentId)?.studentName;

    it('should name a student linked to the owner', async () => {
      const { world, collaborationId } = seedActivityNaming([STUDENT_ID], [{ trainerId: OWNER_TRAINER_ID, studentId: STUDENT_ID }]);

      const { items } = await list(world, collaborationId);

      expect(nameOf(items, STUDENT_ID)).toBe(STUDENT_NAME);
    });

    it('should answer studentName null for an id of a user who is not a student of the owner', async () => {
      const { world, collaborationId } = seedActivityNaming([STRANGER_USER_ID], []);

      const { items } = await list(world, collaborationId);

      expect(items[0]).toMatchObject({ studentId: STRANGER_USER_ID, studentName: null });
    });

    it("should answer studentName null for a student of another owner only", async () => {
      const { world, collaborationId } = seedActivityNaming([STRANGER_USER_ID], [{ trainerId: OTHER_OWNER_TRAINER_ID, studentId: STRANGER_USER_ID }]);

      const { items } = await list(world, collaborationId);

      expect(items[0]).toMatchObject({ studentId: STRANGER_USER_ID, studentName: null });
    });

    it('should name the linked student and hide the unrelated user in the same page', async () => {
      const { world, collaborationId } = seedActivityNaming(
        [STUDENT_ID, STRANGER_USER_ID],
        [{ trainerId: OWNER_TRAINER_ID, studentId: STUDENT_ID }],
      );

      const { items } = await list(world, collaborationId);

      expect([nameOf(items, STUDENT_ID), nameOf(items, STRANGER_USER_ID)]).toEqual([STUDENT_NAME, null]);
    });
  });

  describe('a failing membership event insert is reported to Sentry and never fails the request', () => {
    const future = () => new Date(NOW.getTime() + HOUR_MS);
    const failingWorld = (collaborations) => seedCollaboratorWorld({ collaborations, failingWrites: [ACTIVITY] });
    const firstId = (world) => world.rows('trainerCollaboration')[0].id;

    it('should create the invite and report the failed "invited" event', async () => {
      const world = failingWorld([]);

      const created = await inviteCollaborator(
        world.prisma,
        { ownerUserId: OWNER_USER_ID, email: NEW_EMAIL, permissions: STUDENTS_VIEW },
        { emailSender: createEmailSender() },
      );

      expect(created).toMatchObject({ status: PENDING });
      expectReportedToSentry();
    });

    it('should change the permissions and report the failed "permissionsChanged" event', async () => {
      const world = failingWorld([collaborationRow()]);

      const updated = await updateCollaboratorPermissions(world.prisma, {
        ownerUserId: OWNER_USER_ID,
        collaborationId: firstId(world),
        permissions: { [STUDENTS]: EDIT },
      });

      expect(updated.permissions[STUDENTS]).toBe(EDIT);
      expectReportedToSentry();
    });

    it.each([
      [ACTIVE, REMOVED],
      [PENDING, REVOKED],
    ])('should end a %s collaboration as %s and report the failed event', async (status, endedStatus) => {
      const world = failingWorld([collaborationRow({ status, expiresAt: future() })]);

      const result = await removeCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: firstId(world) });

      expect(result).toMatchObject({ status: endedStatus });
      expectReportedToSentry();
    });

    it('should accept by id and report the failed "accepted" event', async () => {
      const world = failingWorld([collaborationRow({ status: PENDING, expiresAt: future() })]);

      const accepted = await acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: firstId(world) });

      expect(accepted).toMatchObject({ status: ACTIVE });
      expectReportedToSentry();
    });

    it('should accept by token and report the failed "accepted" event', async () => {
      const emailSender = createEmailSender();
      const world = failingWorld([]);
      await inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email: COLLABORATOR_EMAIL, permissions: STUDENTS_VIEW }, { emailSender });
      Sentry.captureException.mockClear();

      const accepted = await acceptCollaboratorInviteByToken(world.prisma, {
        userId: COLLABORATOR_USER_ID,
        token: inviteTokenFrom(emailSender.sendCollaboratorInviteEmail),
      });

      expect(accepted).toMatchObject({ status: ACTIVE });
      expectReportedToSentry();
    });

    it('should decline and report the failed "declined" event', async () => {
      const world = failingWorld([collaborationRow({ status: PENDING, expiresAt: future() })]);

      const declined = await declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: firstId(world) });

      expect(declined).toMatchObject({ status: DECLINED });
      expectReportedToSentry();
    });

    it('should leave and report the failed "left" event', async () => {
      const world = failingWorld([collaborationRow()]);

      const left = await leaveCollaboration(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: firstId(world) });

      expect(left).toMatchObject({ status: LEFT });
      expectReportedToSentry();
    });

    it('should report nothing to Sentry when the membership event is stored', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });

      await leaveCollaboration(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: firstId(world) });

      expect(Sentry.captureException).not.toHaveBeenCalled();
    });
  });
});
