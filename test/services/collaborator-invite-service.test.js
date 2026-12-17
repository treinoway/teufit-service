import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  previewCollaboratorInvite,
  acceptCollaboratorInviteByToken,
  acceptCollaboratorInvite,
  declineCollaboratorInvite,
  declineCollaboratorInviteByToken,
  listMyCollaborations,
  leaveCollaboration,
} from '../../src/services/collaborator-invite-service.js';
import { inviteCollaborator, removeCollaborator } from '../../src/services/collaborator-service.js';
import { acceptPendingInvitesForUser } from '../../src/services/student-invite-service.js';
import { isUserEmailVerified } from '../../src/services/email-verified-guard.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityEvent,
  COLLABORATOR_CAP,
  COLLABORATOR_INVITE_TTL_MS,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_NAME,
  OTHER_OWNER_USER_ID,
  OTHER_OWNER_TRAINER_ID,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  STRANGER_USER_ID,
  NEW_EMAIL,
  UNKNOWN_ID,
  collaborationRow,
  createEmailSender,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { FREE, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { PENDING, ACTIVE, DECLINED, REVOKED, REMOVED, LEFT } = CollaborationStatus;
const STUDENTS_EDIT = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.EDIT });
const UNKNOWN_TOKEN = 'this-token-was-never-issued';
const AFTER_TTL = new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS + MINUTE_MS);
const MIXED_CASE_USER_ID = '77777777-1111-4777-8777-777777777777';
const MIXED_CASE_EMAIL = 'Nova.Colega@Example.com';

// Seeds the default world plus a verified account whose stored email is NEW_EMAIL in mixed case.
function seedWithMixedCaseAccount() {
  return seedCollaboratorWorld({
    extra: {
      user: [{ id: MIXED_CASE_USER_ID, email: MIXED_CASE_EMAIL, firstName: 'Nova', lastName: 'Colega', roles: [], status: UserStatus.ACTIVE }],
      account: [{ userId: MIXED_CASE_USER_ID, provider: 'email', verifiedAt: new Date(NOW.getTime() - MINUTE_MS) }],
    },
  });
}

// Membership activity rows of the given event.
function membershipEvents(world, event) {
  return world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.MEMBERSHIP, event });
}

describe('collaborator-invite-service (collaborator side)', () => {
  let emailSender;

  const inviteAs = async (world, { ownerUserId = OWNER_USER_ID, email = COLLABORATOR_EMAIL } = {}) => {
    const created = await inviteCollaborator(world.prisma, { ownerUserId, email, permissions: STUDENTS_EDIT }, { emailSender });
    return { id: created.id, token: inviteTokenFrom(emailSender.sendCollaboratorInviteEmail) };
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

  describe('previewCollaboratorInvite', () => {
    it('should answer the owner name, a masked email, whether the account exists and the status', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world);

      const preview = await previewCollaboratorInvite(world.prisma, { token });

      expect(preview).toEqual({ ownerName: OWNER_NAME, emailMasked: expect.any(String), accountExists: true, status: PENDING });
    });

    it('should never reveal the whole invited email', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world);

      const { emailMasked } = await previewCollaboratorInvite(world.prisma, { token });

      expect(emailMasked).not.toBe(COLLABORATOR_EMAIL);
      expect(emailMasked).not.toContain('beatriz');
    });

    it('should answer accountExists false for an email without an account', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world, { email: NEW_EMAIL });

      const preview = await previewCollaboratorInvite(world.prisma, { token });

      expect(preview.accountExists).toBe(false);
    });

    it('should find the account whatever the case of its stored email', async () => {
      const world = seedCollaboratorWorld({
        extra: { user: [{ email: 'Nova.Colega@Example.com', firstName: 'Nova', lastName: 'Colega', roles: [], status: UserStatus.ACTIVE }] },
      });
      const { token } = await inviteAs(world, { email: NEW_EMAIL });

      const preview = await previewCollaboratorInvite(world.prisma, { token });

      expect(preview.accountExists).toBe(true);
    });

    it('should answer 404 collaborator.invite.notFound for an unknown token', async () => {
      const world = seedCollaboratorWorld();

      await expect(previewCollaboratorInvite(world.prisma, { token: UNKNOWN_TOKEN })).rejects.toMatchObject({
        httpStatus: 404,
        messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND,
      });
    });

    it('should answer 410 collaborator.invite.expired once the 7 days passed', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world);
      vi.setSystemTime(AFTER_TTL);

      await expect(previewCollaboratorInvite(world.prisma, { token })).rejects.toMatchObject({
        httpStatus: 410,
        messageCode: CollaboratorMessageCode.INVITE_EXPIRED,
      });
    });
  });

  describe('acceptCollaboratorInviteByToken', () => {
    const accept = (world, token, userId = COLLABORATOR_USER_ID) => acceptCollaboratorInviteByToken(world.prisma, { userId, token });

    it('should make the collaboration ACTIVE and bind it to the accepting user', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      const accepted = await accept(world, token);

      expect(accepted).toMatchObject({ id, status: ACTIVE });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID, acceptedAt: NOW });
    });

    it('should store an `accepted` membership activity by the collaborator', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      await accept(world, token);

      expect(membershipEvents(world, CollaboratorActivityEvent.ACCEPTED)).toEqual([
        expect.objectContaining({ collaborationId: id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should refuse a user whose email is not the invited one with 403 collaborator.invite.emailMismatch', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      await expect(accept(world, token, STRANGER_USER_ID)).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: PENDING, collaboratorUserId: null });
    });

    it('should accept a matching but unverified email, since the emailed token proves control of the inbox', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await inviteAs(world);

      const accepted = await accept(world, token);

      expect(accepted).toMatchObject({ id, status: ACTIVE });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID, acceptedAt: NOW });
    });

    it('should leave the email unverified after accepting with an unverified email, creating or verifying no account', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { token } = await inviteAs(world);
      const accountsBefore = world.rows('account');

      await accept(world, token);

      expect(world.rows('account')).toEqual(accountsBefore);
      expect(world.rows('account', { userId: COLLABORATOR_USER_ID })).toEqual([expect.objectContaining({ verifiedAt: null })]);
      expect(await isUserEmailVerified(world.prisma, COLLABORATOR_USER_ID)).toBe(false);
    });

    it('should still refuse an unverified user whose email is not the invited one with 403 collaborator.invite.emailMismatch', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await inviteAs(world, { email: NEW_EMAIL });

      await expect(accept(world, token)).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: PENDING, collaboratorUserId: null });
    });

    it('should refuse an invite accepted already with 409 collaborator.invite.notPending', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world);
      await accept(world, token);

      await expect(accept(world, token)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING });
    });

    it('should refuse a revoked invite with 409 collaborator.invite.notPending', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);
      await removeCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id });

      await expect(accept(world, token)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING });
      expect(world.row('trainerCollaboration', { id }).status).toBe(REVOKED);
    });

    it('should refuse an invite past its TTL with 410 collaborator.invite.expired', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);
      vi.setSystemTime(AFTER_TTL);

      await expect(accept(world, token)).rejects.toMatchObject({ httpStatus: 410, messageCode: CollaboratorMessageCode.INVITE_EXPIRED });
      expect(world.row('trainerCollaboration', { id }).collaboratorUserId).toBeNull();
    });

    it('should answer 404 collaborator.invite.notFound for an unknown token', async () => {
      const world = seedCollaboratorWorld();

      await expect(accept(world, UNKNOWN_TOKEN)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND });
    });

    it('should match the account email to the invite case-insensitively', async () => {
      const world = seedWithMixedCaseAccount();
      const { id, token } = await inviteAs(world, { email: NEW_EMAIL });

      await accept(world, token, MIXED_CASE_USER_ID);

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: MIXED_CASE_USER_ID });
    });
  });

  describe('declineCollaboratorInviteByToken (accept page /colaborar?token=)', () => {
    const decline = (world, token, userId = COLLABORATOR_USER_ID) => declineCollaboratorInviteByToken(world.prisma, { userId, token });

    it('should turn the pending invite into DECLINED without binding the user', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      const declined = await decline(world, token);

      expect(declined).toMatchObject({ id, status: DECLINED });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: DECLINED, collaboratorUserId: null, acceptedAt: null });
    });

    it('should store a `declined` membership activity by the collaborator', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      await decline(world, token);

      expect(membershipEvents(world, CollaboratorActivityEvent.DECLINED)).toEqual([
        expect.objectContaining({ collaborationId: id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should match the account email to the invite case-insensitively', async () => {
      const world = seedWithMixedCaseAccount();
      const { id, token } = await inviteAs(world, { email: NEW_EMAIL });

      await decline(world, token, MIXED_CASE_USER_ID);

      expect(world.row('trainerCollaboration', { id }).status).toBe(DECLINED);
    });

    it('should refuse a user whose email is not the invited one with 403 collaborator.invite.emailMismatch', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);

      await expect(decline(world, token, STRANGER_USER_ID)).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      });
      expect(world.row('trainerCollaboration', { id }).status).toBe(PENDING);
    });

    it('should decline for a matching but unverified email, since the emailed token proves control of the inbox', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await inviteAs(world);

      const declined = await decline(world, token);

      expect(declined).toMatchObject({ id, status: DECLINED });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: DECLINED, collaboratorUserId: null });
      expect(await isUserEmailVerified(world.prisma, COLLABORATOR_USER_ID)).toBe(false);
    });

    it('should still refuse an unverified user whose email is not the invited one with 403 collaborator.invite.emailMismatch', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id, token } = await inviteAs(world, { email: NEW_EMAIL });

      await expect(decline(world, token)).rejects.toMatchObject({ httpStatus: 403, messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH });
      expect(world.row('trainerCollaboration', { id }).status).toBe(PENDING);
    });

    it('should answer 404 collaborator.invite.notFound for an unknown token', async () => {
      const world = seedCollaboratorWorld();

      await expect(decline(world, UNKNOWN_TOKEN)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND });
    });

    it('should refuse an invite past its TTL with 410 collaborator.invite.expired', async () => {
      const world = seedCollaboratorWorld();
      const { token } = await inviteAs(world);
      vi.setSystemTime(AFTER_TTL);

      await expect(decline(world, token)).rejects.toMatchObject({ httpStatus: 410, messageCode: CollaboratorMessageCode.INVITE_EXPIRED });
    });

    it('should refuse an invite accepted already with 409 collaborator.invite.notPending and keep it ACTIVE', async () => {
      const world = seedCollaboratorWorld();
      const { id, token } = await inviteAs(world);
      await acceptCollaboratorInviteByToken(world.prisma, { userId: COLLABORATOR_USER_ID, token });

      await expect(decline(world, token)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING });
      expect(world.row('trainerCollaboration', { id }).status).toBe(ACTIVE);
    });
  });

  describe('acceptCollaboratorInvite (by id, from the in-app list)', () => {
    it('should make a pending invite of the verified email ACTIVE', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);

      await acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id });

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: ACTIVE, collaboratorUserId: COLLABORATOR_USER_ID });
    });

    it('should refuse an invite that is no longer pending with 409 collaborator.invite.notPending', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);
      await removeCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId: id });

      await expect(acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 409,
        messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING,
      });
    });

    it('should refuse another account with 403 collaborator.invite.emailMismatch, like the token flow', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);

      await expect(acceptCollaboratorInvite(world.prisma, { userId: STRANGER_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      });
      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: PENDING, collaboratorUserId: null });
    });

    it('should refuse the invited but unverified account with 403 collaborator.invite.emailNotVerified', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id } = await inviteAs(world);

      await expect(acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_NOT_VERIFIED,
      });
    });

    it('should answer 404 collaborator.invite.notFound for an unknown id', async () => {
      const world = seedCollaboratorWorld();

      await expect(acceptCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: UNKNOWN_ID })).rejects.toMatchObject({
        httpStatus: 404,
        messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND,
      });
    });
  });

  describe('declineCollaboratorInvite', () => {
    it('should turn the pending invite into DECLINED, never binding the user', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);

      await declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id });

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: DECLINED });
      expect(world.row('trainerCollaboration', { id }).acceptedAt).toBeNull();
    });

    it('should store a `declined` membership activity by the collaborator', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);

      await declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id });

      expect(membershipEvents(world, CollaboratorActivityEvent.DECLINED)).toEqual([
        expect.objectContaining({ collaborationId: id, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it('should refuse another account with 403 collaborator.invite.emailMismatch and keep the invite PENDING', async () => {
      const world = seedCollaboratorWorld();
      const { id } = await inviteAs(world);

      await expect(declineCollaboratorInvite(world.prisma, { userId: STRANGER_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_MISMATCH,
      });
      expect(world.row('trainerCollaboration', { id }).status).toBe(PENDING);
    });

    it('should refuse the invited but unverified account with 403 collaborator.invite.emailNotVerified and keep the invite PENDING', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      const { id } = await inviteAs(world);

      await expect(declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_NOT_VERIFIED,
      });
      expect(world.row('trainerCollaboration', { id }).status).toBe(PENDING);
    });

    it('should answer 404 collaborator.invite.notFound for an unknown id', async () => {
      const world = seedCollaboratorWorld();

      await expect(declineCollaboratorInvite(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: UNKNOWN_ID })).rejects.toMatchObject({
        httpStatus: 404,
        messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND,
      });
    });
  });

  describe('listMyCollaborations', () => {
    const listMine = (world, userId = COLLABORATOR_USER_ID) => listMyCollaborations(world.prisma, { userId });

    it.each([DIAMOND, BETA])('should list an active collaboration with the owner, permissions and an active %s owner plan', async (tier) => {
      const world = seedCollaboratorWorld({ ownerTier: tier, collaborations: [collaborationRow({ permissions: STUDENTS_EDIT })] });
      const [{ id }] = world.rows('trainerCollaboration');

      const { items } = await listMine(world);

      expect(items).toEqual([
        expect.objectContaining({
          id,
          status: ACTIVE,
          owner: expect.objectContaining({ name: OWNER_NAME, avatarUrl: null }),
          permissions: STUDENTS_EDIT,
          ownerPlanActive: true,
          ownerPlan: expect.objectContaining({ tier, limits: expect.objectContaining({ collaboratorCap: COLLABORATOR_CAP }) }),
        }),
      ]);
    });

    it('should keep listing the collaboration with ownerPlanActive false once the owner dropped to FREE', async () => {
      const world = seedCollaboratorWorld({ ownerTier: FREE, collaborations: [collaborationRow()] });

      const { items } = await listMine(world);

      expect(items).toEqual([expect.objectContaining({ ownerPlanActive: false, ownerPlan: expect.objectContaining({ tier: FREE }) })]);
    });

    it.each([REMOVED, LEFT])('should not list a %s collaboration', async (status) => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status })] });

      const { items } = await listMine(world);

      expect(items).toEqual([]);
    });

    it('should list the pending invites addressed to the verified email, from every owner', async () => {
      const world = seedCollaboratorWorld();
      const mine = await inviteAs(world);
      const fromOther = await inviteAs(world, { ownerUserId: OTHER_OWNER_USER_ID });
      await inviteAs(world, { email: NEW_EMAIL });

      const { invites } = await listMine(world);

      expect(invites.map((invite) => invite.id).sort()).toEqual([mine.id, fromOther.id].sort());
      expect(invites).toEqual(expect.arrayContaining([expect.objectContaining({ id: mine.id, owner: expect.objectContaining({ name: OWNER_NAME }) })]));
    });

    it('should list no invite while the email is not verified', async () => {
      const world = seedCollaboratorWorld({ collaboratorVerified: false });
      await inviteAs(world);

      const { invites } = await listMine(world);

      expect(invites).toEqual([]);
    });

    it('should not list an invite past its TTL', async () => {
      const world = seedCollaboratorWorld();
      await inviteAs(world);
      vi.setSystemTime(AFTER_TTL);

      const { invites } = await listMine(world);

      expect(invites).toEqual([]);
    });

    it("should answer empty lists to a user who collaborates nowhere", async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });

      await expect(listMine(world, STRANGER_USER_ID)).resolves.toEqual({ items: [], invites: [] });
    });
  });

  describe('new account created through the invite link (no auto-accept)', () => {
    const signUpAndVerify = async (world) => {
      const user = await world.prisma.user.create({
        data: { id: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, firstName: 'Beatriz', lastName: 'Lima', roles: [], status: UserStatus.ACTIVE },
      });
      await world.prisma.account.create({ data: { userId: user.id, provider: 'email', verifiedAt: new Date(NOW.getTime() + HOUR_MS) } });
      await acceptPendingInvitesForUser(world.prisma, user);
      return user;
    };

    it('should keep the invite PENDING after signup and email verification', async () => {
      const world = seedCollaboratorWorld({ collaboratorExists: false });
      const { id } = await inviteAs(world);

      await signUpAndVerify(world);

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: PENDING, collaboratorUserId: null });
    });

    it('should show the invite in GET /my/collaborations of the new account', async () => {
      const world = seedCollaboratorWorld({ collaboratorExists: false });
      const { id } = await inviteAs(world);
      vi.setSystemTime(new Date(NOW.getTime() + 2 * HOUR_MS));

      await signUpAndVerify(world);
      const { items, invites } = await listMyCollaborations(world.prisma, { userId: COLLABORATOR_USER_ID });

      expect(items).toEqual([]);
      expect(invites).toEqual([expect.objectContaining({ id })]);
    });
  });

  describe('leaveCollaboration', () => {
    it('should turn the active collaboration into LEFT', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const [{ id }] = world.rows('trainerCollaboration');

      await leaveCollaboration(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id });

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: LEFT, endedAt: NOW });
    });

    it('should store a `left` membership activity by the collaborator', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const [{ id }] = world.rows('trainerCollaboration');

      await leaveCollaboration(world.prisma, { userId: COLLABORATOR_USER_ID, collaborationId: id });

      expect(membershipEvents(world, CollaboratorActivityEvent.LEFT)).toEqual([
        expect.objectContaining({ collaborationId: id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: COLLABORATOR_USER_ID }),
      ]);
    });

    it("should answer 404 collaborator.notFound for someone else's collaboration and leave it ACTIVE", async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(leaveCollaboration(world.prisma, { userId: STRANGER_USER_ID, collaborationId: id })).rejects.toMatchObject({
        httpStatus: 404,
        messageCode: CollaboratorMessageCode.NOT_FOUND,
      });
      expect(world.row('trainerCollaboration', { id }).status).toBe(ACTIVE);
    });
  });
});
