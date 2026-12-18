import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { inviteCollaborator, updateCollaboratorPermissions } from '../../src/services/collaborator-service.js';
import { acceptCollaboratorInvite } from '../../src/services/collaborator-invite-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityEvent,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  OWNER_USER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, ACTIVE, REVOKED, REMOVED } = CollaborationStatus;
const { STUDENTS, LIBRARY } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const COLLABORATION = 'trainerCollaboration';
const WRITE_METHODS = Object.freeze(['update', 'updateMany', 'upsert']);
const STUDENTS_VIEW = permissionsWith({ [STUDENTS]: VIEW });
const LIBRARY_EDIT = permissionsWith({ [LIBRARY]: EDIT });
const RESEND_FAILURE = { error: { name: 'application_error', message: 'Resend is down' } };
const NOT_FOUND = 404;

/**
 * Wraps the world's client so that `concurrentWrite` runs once, right before the first write to trainerCollaboration, as a request racing this one would.
 * @param {{ prisma: object }} world
 * @param {() => Promise<unknown>} concurrentWrite
 * @returns {object}
 */
function prismaWithWriteBeforeFirstCollaborationWrite(world, concurrentWrite) {
  let written = false;
  const collaborations = new Proxy({}, {
    get: (_target, method) => async (args) => {
      if (!written && WRITE_METHODS.includes(method)) {
        written = true;
        await concurrentWrite();
      }
      return world.prisma[COLLABORATION][method](args);
    },
  });
  const client = new Proxy({}, {
    get(_target, property) {
      if (property === 'then' || typeof property !== 'string') return undefined;
      if (property === COLLABORATION) return collaborations;
      if (property === '$transaction') return async (work) => (typeof work === 'function' ? work(client) : Promise.all(work));
      return world.prisma[property];
    },
  });
  return client;
}

describe('collaborator-service re-review fixes', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('inviteCollaborator: email failure rollback deletes the invite only while it is still PENDING', () => {
    const acceptWhileEmailIsSent = (world) =>
      vi.fn(async () => {
        const invite = world.row(COLLABORATION, { email: COLLABORATOR_EMAIL, status: PENDING });
        await acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: invite.id });
        return RESEND_FAILURE;
      });

    it('should keep the collaboration accepted (ACTIVE) between the commit and the email failure', async () => {
      const world = seedCollaboratorWorld();
      const emailSender = { sendCollaboratorInviteEmail: acceptWhileEmailIsSent(world) };

      await inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email: COLLABORATOR_EMAIL, permissions: STUDENTS_VIEW }, { emailSender }).catch(
        () => null,
      );

      expect(world.rows(COLLABORATION, { email: COLLABORATOR_EMAIL })).toEqual([
        expect.objectContaining({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should still remove the invite when it is PENDING at the email failure', async () => {
      const world = seedCollaboratorWorld();
      const emailSender = { sendCollaboratorInviteEmail: vi.fn().mockResolvedValue(RESEND_FAILURE) };

      await expect(
        inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email: COLLABORATOR_EMAIL, permissions: STUDENTS_VIEW }, { emailSender }),
      ).rejects.toMatchObject({ httpStatus: 502, messageCode: CollaboratorMessageCode.INVITE_EMAIL_SEND_FAILED });
      expect(world.rows(COLLABORATION)).toEqual([]);
    });
  });

  describe('updateCollaboratorPermissions racing a remove (PATCH /trainer/collaborators/:id)', () => {
    const permissionsChangedEvents = (world) => world.rows('collaboratorActivity', { event: CollaboratorActivityEvent.PERMISSIONS_CHANGED });

    it.each([
      [ACTIVE, REMOVED],
      [PENDING, REVOKED],
    ])('should answer 404 collaborator.notFound when the %s collaboration became %s right before the write', async (liveStatus, endedStatus) => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: liveStatus, permissions: STUDENTS_VIEW })] });
      const [{ id }] = world.rows(COLLABORATION);
      const prisma = prismaWithWriteBeforeFirstCollaborationWrite(world, () =>
        world.prisma[COLLABORATION].update({ where: { id }, data: { status: endedStatus, endedAt: NOW } }),
      );

      await expect(
        updateCollaboratorPermissions(prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id, permissions: LIBRARY_EDIT }),
      ).rejects.toMatchObject({ httpStatus: NOT_FOUND, messageCode: CollaboratorMessageCode.NOT_FOUND });
    });

    it('should leave the removed row with its old permissions', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE, permissions: STUDENTS_VIEW })] });
      const [{ id }] = world.rows(COLLABORATION);
      const prisma = prismaWithWriteBeforeFirstCollaborationWrite(world, () =>
        world.prisma[COLLABORATION].update({ where: { id }, data: { status: REMOVED, endedAt: NOW } }),
      );

      await updateCollaboratorPermissions(prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id, permissions: LIBRARY_EDIT }).catch(() => null);

      expect(world.row(COLLABORATION, { id })).toMatchObject({ status: REMOVED, permissions: STUDENTS_VIEW });
    });

    it('should record no permissionsChanged event', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE, permissions: STUDENTS_VIEW })] });
      const [{ id }] = world.rows(COLLABORATION);
      const prisma = prismaWithWriteBeforeFirstCollaborationWrite(world, () =>
        world.prisma[COLLABORATION].update({ where: { id }, data: { status: REMOVED, endedAt: NOW } }),
      );

      await updateCollaboratorPermissions(prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id, permissions: LIBRARY_EDIT }).catch(() => null);

      expect(permissionsChangedEvents(world)).toEqual([]);
    });

    it('should still update a collaboration that stays live', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE, permissions: STUDENTS_VIEW })] });
      const [{ id }] = world.rows(COLLABORATION);

      await updateCollaboratorPermissions(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id, permissions: LIBRARY_EDIT });

      expect(world.row(COLLABORATION, { id })).toMatchObject({ status: ACTIVE, permissions: LIBRARY_EDIT });
      expect(permissionsChangedEvents(world)).toHaveLength(1);
    });
  });
});
