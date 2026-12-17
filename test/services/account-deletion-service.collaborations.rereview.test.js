import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({
  default: { deleteFile: vi.fn() },
}));

import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { deleteOwnAccount } from '../../src/services/account-deletion-service.js';
import { CollaborationStatus } from '../../src/constants/collaborator.js';
import {
  NOW,
  LONG_AGO,
  OWNER_TRAINER_ID,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  collaborationRow,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { EXPIRED, DECLINED, REVOKED } = CollaborationStatus;
const COLLABORATION = 'trainerCollaboration';
const STORED_MIXED_CASE_EMAIL = '  Beatriz@Example.COM ';

// Builds an invite stored as EXPIRED (never accepted) addressed to `email`.
function expiredInviteTo(email, overrides = {}) {
  return collaborationRow({ status: EXPIRED, email, collaboratorUserId: null, acceptedAt: null, expiresAt: LONG_AGO, ...overrides });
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

describe('account-deletion-service re-review: EXPIRED invites addressed to the deleted email', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    s3BucketHandler.deleteFile.mockResolvedValue(undefined);
  });

  afterEach(() => {
    state.world = null;
    vi.useRealTimers();
  });

  it.each([OWNER_TRAINER_ID, OTHER_OWNER_TRAINER_ID])('should delete the EXPIRED invite of owner %s matching the email case-insensitively', async (ownerTrainerId) => {
    const world = await seedDeletableCollaborator([expiredInviteTo(COLLABORATOR_EMAIL, { ownerTrainerId })]);
    const [{ id }] = world.rows(COLLABORATION);

    await deleteOwnAccount(COLLABORATOR_USER_ID);

    expect(world.row(COLLABORATION, { id })).toBeNull();
  });

  it('should keep the EXPIRED invites addressed to other emails', async () => {
    const world = await seedDeletableCollaborator([expiredInviteTo(NEW_EMAIL)]);
    const [{ id }] = world.rows(COLLABORATION);

    await deleteOwnAccount(COLLABORATOR_USER_ID);

    expect(world.row(COLLABORATION, { id }).status).toBe(EXPIRED);
  });

  it.each([DECLINED, REVOKED])('should leave a %s invite addressed to the email as it is (retention decided later)', async (status) => {
    const world = await seedDeletableCollaborator([expiredInviteTo(COLLABORATOR_EMAIL, { status })]);
    const [{ id }] = world.rows(COLLABORATION);

    await deleteOwnAccount(COLLABORATOR_USER_ID);

    expect(world.row(COLLABORATION, { id }).status).toBe(status);
  });
});
