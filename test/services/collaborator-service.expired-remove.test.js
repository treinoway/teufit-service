import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  listCollaborators,
  removeCollaborator,
  resendCollaboratorInvite,
  updateCollaboratorPermissions,
} from '../../src/services/collaborator-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityEvent,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  LONG_AGO,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  collaborationRow,
  createEmailSender,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, EXPIRED, REVOKED } = CollaborationStatus;
const COLLABORATION = 'trainerCollaboration';
const NOT_FOUND = 404;
const CONFLICT = 409;

// Builds an invite of the owner that is stored as EXPIRED (expired on a re-invite or by a job).
function storedExpiredInvite() {
  return collaborationRow({ status: EXPIRED, collaboratorUserId: null, acceptedAt: null, lastSentAt: LONG_AGO });
}

// Builds an invite still stored as PENDING whose TTL passed (the owner sees it as EXPIRED).
function stalePendingInvite() {
  return collaborationRow({ status: PENDING, expiresAt: new Date(NOW.getTime() - MINUTE_MS), lastSentAt: LONG_AGO });
}

describe('collaborator-service: the owner removes an expired invite from the list', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const seedOne = (row) => {
    const world = seedCollaboratorWorld({ collaborations: [row] });
    return { world, id: world.rows(COLLABORATION)[0].id };
  };
  const remove = (world, collaborationId) => removeCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId });
  const revokedEvents = (world) =>
    world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.MEMBERSHIP, event: CollaboratorActivityEvent.REVOKED });

  describe.each([
    ['stored as EXPIRED', storedExpiredInvite],
    ['still PENDING past its TTL', stalePendingInvite],
  ])('removeCollaborator on an invite %s', (_label, buildRow) => {
    it('should answer the invite as REVOKED', async () => {
      const { world, id } = seedOne(buildRow());

      await expect(remove(world, id)).resolves.toEqual({ id, status: REVOKED });
    });

    it('should store REVOKED with endedAt', async () => {
      const { world, id } = seedOne(buildRow());

      await remove(world, id);

      expect(world.row(COLLABORATION, { id })).toMatchObject({ status: REVOKED, endedAt: NOW });
    });

    it('should record a "revoked" membership event acted by the owner', async () => {
      const { world, id } = seedOne(buildRow());

      await remove(world, id);

      expect(revokedEvents(world)).toEqual([
        expect.objectContaining({ collaborationId: id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: OWNER_USER_ID }),
      ]);
    });

    it("should take it out of the owner's list", async () => {
      const { world, id } = seedOne(buildRow());

      await remove(world, id);

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });
      expect(items.map((item) => item.id)).not.toContain(id);
    });
  });

  describe('other owner actions on a stored EXPIRED invite stay refused', () => {
    it('should answer 404 collaborator.notFound to a permission change', async () => {
      const { world, id } = seedOne(storedExpiredInvite());

      const update = updateCollaboratorPermissions(world.prisma, {
        ownerUserId: OWNER_USER_ID,
        collaborationId: id,
        permissions: permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.VIEW }),
      });

      await expect(update).rejects.toMatchObject({ httpStatus: NOT_FOUND, messageCode: CollaboratorMessageCode.NOT_FOUND });
    });

    it('should answer 409 collaborator.invite.notPending to a resend', async () => {
      const { world, id } = seedOne(storedExpiredInvite());

      const resend = resendCollaboratorInvite(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id }, { emailSender: createEmailSender() });

      await expect(resend).rejects.toMatchObject({ httpStatus: CONFLICT, messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING });
    });
  });
});
