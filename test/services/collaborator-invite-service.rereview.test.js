import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  previewCollaboratorInvite,
  acceptCollaboratorInviteByToken,
  acceptCollaboratorInvite,
  declineCollaboratorInviteByToken,
  declineCollaboratorInvite,
} from '../../src/services/collaborator-invite-service.js';
import { inviteCollaborator } from '../../src/services/collaborator-service.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  COLLABORATOR_INVITE_TTL_MS,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  createEmailSender,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { EXPIRED } = CollaborationStatus;
const STUDENTS_EDIT = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.EDIT });
const AFTER_TTL = new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS + MINUTE_MS);
const GONE = 410;
const COLLABORATION = 'trainerCollaboration';

describe('collaborator-invite-service re-review: an invite stored as EXPIRED answers 410 like a pending one past its TTL', () => {
  let emailSender;

  const invite = async (world, email) => {
    const created = await inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email, permissions: STUDENTS_EDIT }, { emailSender });
    return { id: created.id, token: inviteTokenFrom(emailSender.sendCollaboratorInviteEmail) };
  };
  const seedStoredExpiredInvite = async () => {
    const world = seedCollaboratorWorld();
    const expiredInvite = await invite(world, COLLABORATOR_EMAIL);
    vi.setSystemTime(AFTER_TTL);
    await invite(world, NEW_EMAIL);
    return { world, ...expiredInvite };
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    emailSender = createEmailSender();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should have the invite stored as EXPIRED once the owner invites again after the TTL', async () => {
    const { world, id } = await seedStoredExpiredInvite();

    expect(world.row(COLLABORATION, { id }).status).toBe(EXPIRED);
  });

  it('should refuse the preview with 410 collaborator.invite.expired', async () => {
    const { world, token } = await seedStoredExpiredInvite();

    await expect(previewCollaboratorInvite(world.prisma, { token })).rejects.toMatchObject({
      httpStatus: GONE,
      messageCode: CollaboratorMessageCode.INVITE_EXPIRED,
    });
  });

  it.each([
    ['acceptCollaboratorInviteByToken', ({ world, token }) => acceptCollaboratorInviteByToken(world.prisma, { userId: COLLABORATOR_USER_ID, token })],
    ['acceptCollaboratorInvite', ({ world, id }) => acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id })],
    ['declineCollaboratorInviteByToken', ({ world, token }) => declineCollaboratorInviteByToken(world.prisma, { userId: COLLABORATOR_USER_ID, token })],
    ['declineCollaboratorInvite', ({ world, id }) => declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id })],
  ])('should refuse %s with 410 collaborator.invite.expired and keep the row EXPIRED', async (_name, answer) => {
    const seeded = await seedStoredExpiredInvite();

    await expect(answer(seeded)).rejects.toMatchObject({ httpStatus: GONE, messageCode: CollaboratorMessageCode.INVITE_EXPIRED });
    expect(seeded.world.row(COLLABORATION, { id: seeded.id })).toMatchObject({ status: EXPIRED, collaboratorUserId: null });
  });
});
