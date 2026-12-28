import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from; `skipTransaction` makes $transaction run nothing.
const state = vi.hoisted(() => ({ world: null, skipTransaction: false }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy(
    {},
    {
      get: (_target, property) => {
        if (property === '$transaction' && state.skipTransaction) return async () => undefined;
        return state.world?.prisma[property];
      },
    },
  ),
}));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({
  default: { deleteFile: vi.fn() },
}));

import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { deleteOwnAccount } from '../../src/services/account-deletion-service.js';
import {
  CollaborationStatus,
  CollaboratorActivityKind,
  CollaboratorActivityEvent,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  OWNER_TRAINER_ID,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  NEW_EMAIL,
  collaborationRow,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { PENDING, ACTIVE, DECLINED, REVOKED, REMOVED, LEFT } = CollaborationStatus;
const COLLABORATION = 'trainerCollaboration';
const STORED_MIXED_CASE_EMAIL = '  Beatriz@Example.COM ';

// Builds a pending invite addressed to `email` that is still valid.
function pendingInviteTo(email, overrides = {}) {
  return collaborationRow({ status: PENDING, email, expiresAt: new Date(NOW.getTime() + HOUR_MS), ...overrides });
}

/**
 * Seeds the collaborator account (stored email in mixed case, no professional profile) and the given collaborations.
 * @param {object[]} collaborations
 */
async function seedDeletableCollaborator(collaborations) {
  const world = seedCollaboratorWorld({ collaborations });
  await world.prisma.user.update({ where: { id: COLLABORATOR_USER_ID }, data: { email: STORED_MIXED_CASE_EMAIL } });
  state.world = world;
  return world;
}

describe('account-deletion-service: collaborations of the deleted user', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    state.skipTransaction = false;
    s3BucketHandler.deleteFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    state.world = null;
    vi.useRealTimers();
  });

  describe('ACTIVE collaborations where the user is the collaborator', () => {
    it.each([OWNER_TRAINER_ID, OTHER_OWNER_TRAINER_ID])('should end the collaboration with owner %s as LEFT with endedAt', async (ownerTrainerId) => {
      const world = await seedDeletableCollaborator([collaborationRow({ status: ACTIVE, ownerTrainerId })]);
      const [{ id }] = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.row(COLLABORATION, { id })).toMatchObject({ status: LEFT, endedAt: NOW });
    });

    it('should record a "left" membership event for each one, acted by the deleted user', async () => {
      const world = await seedDeletableCollaborator([
        collaborationRow({ status: ACTIVE }),
        collaborationRow({ status: ACTIVE, ownerTrainerId: OTHER_OWNER_TRAINER_ID }),
      ]);
      const collaborations = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      const events = world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.MEMBERSHIP, event: CollaboratorActivityEvent.LEFT });
      expect(events).toHaveLength(collaborations.length);
      expect(events).toEqual(
        expect.arrayContaining(
          collaborations.map((collaboration) =>
            expect.objectContaining({
              collaborationId: collaboration.id,
              ownerTrainerId: collaboration.ownerTrainerId,
              actorUserId: COLLABORATOR_USER_ID,
            }),
          ),
        ),
      );
    });

    it.each([REMOVED, DECLINED, REVOKED])('should leave a %s collaboration of the user as it is, with no event', async (status) => {
      const world = await seedDeletableCollaborator([collaborationRow({ status })]);
      const [{ id }] = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.row(COLLABORATION, { id }).status).toBe(status);
      expect(world.rows('collaboratorActivity')).toEqual([]);
    });

    it("should leave another collaborator's ACTIVE collaboration untouched", async () => {
      const world = await seedDeletableCollaborator([
        collaborationRow({ status: ACTIVE, email: 'diego@example.com', collaboratorUserId: STRANGER_USER_ID }),
      ]);
      const [{ id }] = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.row(COLLABORATION, { id }).status).toBe(ACTIVE);
    });
  });

  describe('PENDING invites addressed to the email of the user (decision: removed, like the other invites of a deleted account)', () => {
    it.each([OWNER_TRAINER_ID, OTHER_OWNER_TRAINER_ID])('should remove the invite of owner %s matching the email case-insensitively', async (ownerTrainerId) => {
      const world = await seedDeletableCollaborator([pendingInviteTo(COLLABORATOR_EMAIL, { ownerTrainerId })]);
      const [{ id }] = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.row(COLLABORATION, { id })).toBeNull();
    });

    it('should keep the pending invites addressed to other emails', async () => {
      const world = await seedDeletableCollaborator([pendingInviteTo(NEW_EMAIL)]);
      const [{ id }] = world.rows(COLLABORATION);

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.row(COLLABORATION, { id }).status).toBe(PENDING);
    });
  });

  describe('atomicity', () => {
    it('should change the collaborations only inside the deletion transaction', async () => {
      const world = await seedDeletableCollaborator([collaborationRow({ status: ACTIVE }), pendingInviteTo(COLLABORATOR_EMAIL, { ownerTrainerId: OTHER_OWNER_TRAINER_ID })]);
      const before = world.rows(COLLABORATION);
      state.skipTransaction = true;

      await deleteOwnAccount(COLLABORATOR_USER_ID);

      expect(world.rows(COLLABORATION)).toEqual(before);
    });
  });
});
