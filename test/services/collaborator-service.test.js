import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  inviteCollaborator,
  listCollaborators,
  updateCollaboratorPermissions,
  resendCollaboratorInvite,
  removeCollaborator,
} from '../../src/services/collaborator-service.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityEvent,
  COLLABORATOR_CAP,
  COLLABORATOR_INVITE_TTL_MS,
  COLLABORATOR_INVITE_RESEND_COOLDOWN_MS,
  COLLABORATOR_INVITE_MAX_SENDS,
  COLLABORATOR_INVITE_DAILY_MAX,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  HOUR_MS,
  MINUTE_MS,
  LONG_AGO,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  OTHER_OWNER_TRAINER_ID,
  STRANGER_USER_ID,
  COLLABORATOR_EMAIL,
  COLLABORATOR_USER_ID,
  NEW_EMAIL,
  UNKNOWN_ID,
  collaborationRow,
  createEmailSender,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { PENDING, ACTIVE, DECLINED, EXPIRED, REVOKED, REMOVED, LEFT } = CollaborationStatus;
const { STUDENTS, LIBRARY, AI, FINANCE } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const VALIDATION_FAILED = { httpStatus: 400, messageCode: 'validation.failed' };
const STUDENTS_VIEW = permissionsWith({ [STUDENTS]: VIEW });
const ENDED_STATUSES = [DECLINED, EXPIRED, REVOKED, REMOVED, LEFT];

// Builds `count` collaborations of the owner with distinct emails in the given status, invited at `invitedAt`.
function collaborationsOf(count, { status, invitedAt = LONG_AGO, prefix = 'seeded' }) {
  return Array.from({ length: count }, (_unused, index) =>
    collaborationRow({
      email: `${prefix}-${index}@example.com`,
      status,
      collaboratorUserId: status === PENDING ? null : `00000000-0000-4000-8000-0000000000${String(index).padStart(2, '0')}`,
      invitedAt,
      lastSentAt: invitedAt,
      expiresAt: new Date(Math.max(invitedAt.getTime(), NOW.getTime()) + COLLABORATOR_INVITE_TTL_MS),
    }),
  );
}

// Membership activity rows of the given event.
function membershipEvents(world, event) {
  return world.rows('collaboratorActivity', { kind: CollaboratorActivityKind.MEMBERSHIP, event });
}

describe('collaborator-service (owner side)', () => {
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
    const invite = (world, overrides = {}) =>
      inviteCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, email: NEW_EMAIL, permissions: STUDENTS_VIEW, ...overrides }, { emailSender });

    describe.each([DIAMOND, BETA])('for an owner on %s', (tier) => {
      it('should create a PENDING collaboration with the lowercased email and the full permissions map', async () => {
        const world = seedCollaboratorWorld({ ownerTier: tier });

        const created = await invite(world, { email: '  Nova.Colega@Example.com ' });

        expect(created).toMatchObject({ id: expect.any(String), email: NEW_EMAIL, status: PENDING, permissions: STUDENTS_VIEW });
      });

      it('should store the invite bound to the owner, valid for 7 days, with one send', async () => {
        const world = seedCollaboratorWorld({ ownerTier: tier });

        const created = await invite(world);

        expect(world.row('trainerCollaboration', { id: created.id })).toMatchObject({
          ownerTrainerId: OWNER_TRAINER_ID,
          collaboratorUserId: null,
          email: NEW_EMAIL,
          status: PENDING,
          sendCount: 1,
          lastSentAt: NOW,
          expiresAt: new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS),
          tokenHash: expect.any(String),
        });
      });

      it('should send one invite email to the invited address carrying a /colaborar?token= link', async () => {
        const world = seedCollaboratorWorld({ ownerTier: tier });

        await invite(world);

        expect(emailSender.sendCollaboratorInviteEmail).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(emailSender.sendCollaboratorInviteEmail.mock.calls[0])).toContain(NEW_EMAIL);
        expect(inviteTokenFrom(emailSender.sendCollaboratorInviteEmail)).toEqual(expect.any(String));
      });

      it('should never store the raw token of the link', async () => {
        const world = seedCollaboratorWorld({ ownerTier: tier });

        const created = await invite(world);
        const token = inviteTokenFrom(emailSender.sendCollaboratorInviteEmail);

        expect(JSON.stringify(world.row('trainerCollaboration', { id: created.id }))).not.toContain(token);
      });
    });

    it.each([FREE, STARTER, PRO, PLATINUM])('should refuse an owner on %s with 403 collaborator.planRequired and send nothing', async (tier) => {
      const world = seedCollaboratorWorld({ ownerTier: tier });

      await expect(invite(world)).rejects.toMatchObject({ httpStatus: 403, messageCode: CollaboratorMessageCode.PLAN_REQUIRED });
      expect(world.rows('trainerCollaboration')).toEqual([]);
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should refuse a user without a Trainer row with 403 collaborator.planRequired', async () => {
      const world = seedCollaboratorWorld();

      await expect(invite(world, { ownerUserId: STRANGER_USER_ID })).rejects.toMatchObject({
        httpStatus: 403,
        messageCode: CollaboratorMessageCode.PLAN_REQUIRED,
      });
    });

    it("should refuse the owner's own email, whatever its case, with 422 collaborator.invite.selfInvite", async () => {
      const world = seedCollaboratorWorld();

      await expect(invite(world, { email: OWNER_EMAIL.toUpperCase() })).rejects.toMatchObject({
        httpStatus: 422,
        messageCode: CollaboratorMessageCode.INVITE_SELF_INVITE,
      });
    });

    it.each([PENDING, ACTIVE])('should refuse an email already %s for the owner with 409 collaborator.invite.alreadyExists', async (status) => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status, expiresAt: new Date(NOW.getTime() + HOUR_MS) })] });

      await expect(invite(world, { email: COLLABORATOR_EMAIL.toUpperCase() })).rejects.toMatchObject({
        httpStatus: 409,
        messageCode: CollaboratorMessageCode.INVITE_ALREADY_EXISTS,
      });
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should invite an email that is pending for another owner', async () => {
      const world = seedCollaboratorWorld({
        collaborations: [collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID, status: PENDING, expiresAt: new Date(NOW.getTime() + HOUR_MS) })],
      });

      await expect(invite(world, { email: COLLABORATOR_EMAIL })).resolves.toMatchObject({ status: PENDING });
    });

    it('should invite again an email whose pending invite passed its TTL, marking the old one EXPIRED', async () => {
      const stale = collaborationRow({ status: PENDING, expiresAt: new Date(NOW.getTime() - MINUTE_MS) });
      const world = seedCollaboratorWorld({ collaborations: [stale] });
      const [staleRow] = world.rows('trainerCollaboration');

      const created = await invite(world, { email: COLLABORATOR_EMAIL });

      expect(created).toMatchObject({ status: PENDING });
      expect(world.row('trainerCollaboration', { id: staleRow.id }).status).toBe(EXPIRED);
    });

    describe('cap of 5 collaborators (pending + active)', () => {
      it('should refuse a 6th with 409 collaborator.limitReached and send nothing', async () => {
        const world = seedCollaboratorWorld({
          collaborations: [...collaborationsOf(3, { status: PENDING, prefix: 'pending' }), ...collaborationsOf(2, { status: ACTIVE, prefix: 'active' })],
        });

        await expect(invite(world)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.LIMIT_REACHED });
        expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
      });

      it.each(ENDED_STATUSES)('should not count %s collaborations', async (status) => {
        const world = seedCollaboratorWorld({
          collaborations: [
            ...collaborationsOf(COLLABORATOR_CAP - 1, { status: ACTIVE, prefix: 'active' }),
            ...collaborationsOf(COLLABORATOR_CAP, { status, prefix: 'ended' }),
          ],
        });

        await expect(invite(world)).resolves.toMatchObject({ status: PENDING });
      });

      it('should not count pending invites past their TTL', async () => {
        const stale = collaborationsOf(COLLABORATOR_CAP, { status: PENDING, prefix: 'stale' }).map((row) => ({
          ...row,
          expiresAt: new Date(NOW.getTime() - MINUTE_MS),
        }));
        const world = seedCollaboratorWorld({ collaborations: stale });

        await expect(invite(world)).resolves.toMatchObject({ status: PENDING });
      });

      it("should not count another owner's collaborations", async () => {
        const foreign = collaborationsOf(COLLABORATOR_CAP, { status: ACTIVE, prefix: 'foreign' }).map((row) => ({
          ...row,
          ownerTrainerId: OTHER_OWNER_TRAINER_ID,
        }));
        const world = seedCollaboratorWorld({ collaborations: foreign });

        await expect(invite(world)).resolves.toMatchObject({ status: PENDING });
      });
    });

    describe('daily limit of 20 invites', () => {
      it('should refuse the 21st invite of the day with 429 collaborator.invite.dailyLimit', async () => {
        const world = seedCollaboratorWorld({
          collaborations: collaborationsOf(COLLABORATOR_INVITE_DAILY_MAX, { status: REVOKED, invitedAt: new Date(NOW.getTime() - HOUR_MS) }),
        });

        await expect(invite(world)).rejects.toMatchObject({ httpStatus: 429, messageCode: CollaboratorMessageCode.INVITE_DAILY_LIMIT });
        expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
      });

      it('should not count invites sent more than a day ago', async () => {
        const world = seedCollaboratorWorld({
          collaborations: collaborationsOf(COLLABORATOR_INVITE_DAILY_MAX, { status: REVOKED, invitedAt: new Date(NOW.getTime() - 25 * HOUR_MS) }),
        });

        await expect(invite(world)).resolves.toMatchObject({ status: PENDING });
      });
    });

    describe('permissions', () => {
      it('should default every missing area to none', async () => {
        const world = seedCollaboratorWorld();

        const created = await invite(world, { permissions: { [LIBRARY]: EDIT } });

        expect(created.permissions).toEqual(permissionsWith({ [LIBRARY]: EDIT }));
      });

      it('should accept ai: edit', async () => {
        const world = seedCollaboratorWorld();

        const created = await invite(world, { permissions: { [AI]: EDIT, [STUDENTS]: EDIT, [LIBRARY]: EDIT, [CollaboratorArea.ANAMNESES]: VIEW } });

        expect(created.permissions[AI]).toBe(EDIT);
      });

      it.each([
        ['an unknown area', { settings: VIEW }],
        ['an unknown level', { [STUDENTS]: 'admin' }],
        ['ai: view', { [AI]: VIEW }],
      ])('should refuse %s with 400 validation.failed and store nothing', async (_label, permissions) => {
        const world = seedCollaboratorWorld();

        await expect(invite(world, { permissions })).rejects.toMatchObject(VALIDATION_FAILED);
        expect(world.rows('trainerCollaboration')).toEqual([]);
      });
    });

    it('should store an `invited` membership activity by the owner', async () => {
      const world = seedCollaboratorWorld();

      const created = await invite(world);

      expect(membershipEvents(world, CollaboratorActivityEvent.INVITED)).toEqual([
        expect.objectContaining({ collaborationId: created.id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: OWNER_USER_ID }),
      ]);
    });
  });

  describe('listCollaborators', () => {
    it("should list the owner's pending and active collaborations, never another owner's", async () => {
      const world = seedCollaboratorWorld({
        collaborations: [
          collaborationRow({ status: ACTIVE }),
          collaborationRow({ status: PENDING, email: NEW_EMAIL, collaboratorUserId: null, expiresAt: new Date(NOW.getTime() + HOUR_MS) }),
          collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID, email: 'foreign@example.com' }),
        ],
      });

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });

      expect(items.map((item) => item.email).sort()).toEqual([COLLABORATOR_EMAIL, NEW_EMAIL].sort());
    });

    it("should answer each item with id, email, status, permissions and the collaborator's name once accepted", async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE })] });

      const { items } = await listCollaborators(world.prisma, { ownerUserId: OWNER_USER_ID });

      expect(items[0]).toMatchObject({
        id: expect.any(String),
        email: COLLABORATOR_EMAIL,
        status: ACTIVE,
        permissions: STUDENTS_VIEW,
        collaborator: expect.objectContaining({ name: 'Beatriz Lima' }),
      });
    });
  });

  describe('updateCollaboratorPermissions', () => {
    const update = (world, collaborationId, permissions = { [STUDENTS]: EDIT, [FINANCE]: VIEW }) =>
      updateCollaboratorPermissions(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId, permissions });

    it.each([ACTIVE, PENDING])('should store the new full permissions map of a %s collaboration', async (status) => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status, expiresAt: new Date(NOW.getTime() + HOUR_MS) })] });
      const [{ id }] = world.rows('trainerCollaboration');

      const updated = await update(world, id);

      const expected = permissionsWith({ [STUDENTS]: EDIT, [FINANCE]: VIEW });
      expect(updated.permissions).toEqual(expected);
      expect(world.row('trainerCollaboration', { id }).permissions).toEqual(expected);
    });

    it('should refuse ai: view with 400 validation.failed and keep the old permissions', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(update(world, id, { [AI]: VIEW })).rejects.toMatchObject(VALIDATION_FAILED);
      expect(world.row('trainerCollaboration', { id }).permissions).toEqual(STUDENTS_VIEW);
    });

    it("should answer 404 collaborator.notFound for another owner's collaboration and leave it untouched", async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(update(world, id)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.NOT_FOUND });
      expect(world.row('trainerCollaboration', { id }).permissions).toEqual(STUDENTS_VIEW);
    });

    it('should answer 404 collaborator.notFound for an unknown id', async () => {
      const world = seedCollaboratorWorld();

      await expect(update(world, UNKNOWN_ID)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.NOT_FOUND });
    });

    it('should store a `permissionsChanged` membership activity by the owner', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow()] });
      const [{ id }] = world.rows('trainerCollaboration');

      await update(world, id);

      expect(membershipEvents(world, CollaboratorActivityEvent.PERMISSIONS_CHANGED)).toEqual([
        expect.objectContaining({ collaborationId: id, ownerTrainerId: OWNER_TRAINER_ID, actorUserId: OWNER_USER_ID }),
      ]);
    });
  });

  describe('resendCollaboratorInvite', () => {
    const pendingSentAt = (lastSentAt, overrides = {}) =>
      collaborationRow({
        status: PENDING,
        email: NEW_EMAIL,
        collaboratorUserId: null,
        invitedAt: lastSentAt,
        lastSentAt,
        expiresAt: new Date(lastSentAt.getTime() + COLLABORATOR_INVITE_TTL_MS),
        ...overrides,
      });
    const resend = (world, collaborationId) =>
      resendCollaboratorInvite(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId }, { emailSender });

    it('should send the email again, count the send and push the expiry to 7 days from now', async () => {
      const world = seedCollaboratorWorld({ collaborations: [pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS))] });
      const [{ id }] = world.rows('trainerCollaboration');

      await resend(world, id);

      expect(emailSender.sendCollaboratorInviteEmail).toHaveBeenCalledTimes(1);
      expect(inviteTokenFrom(emailSender.sendCollaboratorInviteEmail)).toEqual(expect.any(String));
      expect(world.row('trainerCollaboration', { id })).toMatchObject({
        status: PENDING,
        sendCount: 2,
        lastSentAt: NOW,
        expiresAt: new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS),
      });
    });

    it('should refuse a resend within 1 h with 429 collaborator.invite.resendCooldown and details.retryAfterSeconds', async () => {
      const world = seedCollaboratorWorld({ collaborations: [pendingSentAt(new Date(NOW.getTime() - 30 * MINUTE_MS))] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(resend(world, id)).rejects.toMatchObject({
        httpStatus: 429,
        messageCode: CollaboratorMessageCode.INVITE_RESEND_COOLDOWN,
        details: { retryAfterSeconds: (COLLABORATOR_INVITE_RESEND_COOLDOWN_MS - 30 * MINUTE_MS) / 1000 },
      });
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should refuse after 5 sends with 409 collaborator.invite.maxSends', async () => {
      const world = seedCollaboratorWorld({
        collaborations: [pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS), { sendCount: COLLABORATOR_INVITE_MAX_SENDS })],
      });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(resend(world, id)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.INVITE_MAX_SENDS });
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should refuse after 20 invites that day with 429 collaborator.invite.dailyLimit', async () => {
      const world = seedCollaboratorWorld({
        collaborations: [
          pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS)),
          ...collaborationsOf(COLLABORATOR_INVITE_DAILY_MAX, { status: REVOKED, invitedAt: new Date(NOW.getTime() - HOUR_MS) }),
        ],
      });
      const { id } = world.row('trainerCollaboration', { email: NEW_EMAIL });

      await expect(resend(world, id)).rejects.toMatchObject({ httpStatus: 429, messageCode: CollaboratorMessageCode.INVITE_DAILY_LIMIT });
      expect(emailSender.sendCollaboratorInviteEmail).not.toHaveBeenCalled();
    });

    it('should refuse an ACTIVE collaboration with 409 collaborator.invite.notPending', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(resend(world, id)).rejects.toMatchObject({ httpStatus: 409, messageCode: CollaboratorMessageCode.INVITE_NOT_PENDING });
    });

    it("should answer 404 collaborator.notFound for another owner's invite", async () => {
      const world = seedCollaboratorWorld({
        collaborations: [pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS), { ownerTrainerId: OTHER_OWNER_TRAINER_ID })],
      });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(resend(world, id)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.NOT_FOUND });
    });

    it('should answer 502 collaborator.invite.emailSendFailed when the email cannot be sent', async () => {
      const world = seedCollaboratorWorld({ collaborations: [pendingSentAt(new Date(NOW.getTime() - 2 * HOUR_MS))] });
      const [{ id }] = world.rows('trainerCollaboration');
      emailSender.sendCollaboratorInviteEmail.mockResolvedValue({ error: { message: 'provider down' } });

      await expect(resend(world, id)).rejects.toMatchObject({
        httpStatus: 502,
        messageCode: CollaboratorMessageCode.INVITE_EMAIL_SEND_FAILED,
      });
    });
  });

  describe('removeCollaborator', () => {
    const remove = (world, collaborationId) => removeCollaborator(world.prisma, { ownerUserId: OWNER_USER_ID, collaborationId });

    it('should turn a PENDING invite into REVOKED and store a `revoked` membership activity', async () => {
      const world = seedCollaboratorWorld({
        collaborations: [collaborationRow({ status: PENDING, expiresAt: new Date(NOW.getTime() + HOUR_MS) })],
      });
      const [{ id }] = world.rows('trainerCollaboration');

      await remove(world, id);

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: REVOKED, endedAt: NOW });
      expect(membershipEvents(world, CollaboratorActivityEvent.REVOKED)).toEqual([
        expect.objectContaining({ collaborationId: id, actorUserId: OWNER_USER_ID }),
      ]);
    });

    it('should turn an ACTIVE collaboration into REMOVED and store a `removed` membership activity', async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ status: ACTIVE })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await remove(world, id);

      expect(world.row('trainerCollaboration', { id })).toMatchObject({ status: REMOVED, endedAt: NOW, collaboratorUserId: COLLABORATOR_USER_ID });
      expect(membershipEvents(world, CollaboratorActivityEvent.REMOVED)).toEqual([
        expect.objectContaining({ collaborationId: id, actorUserId: OWNER_USER_ID }),
      ]);
    });

    it('should let an owner who dropped to FREE still remove a collaborator', async () => {
      const world = seedCollaboratorWorld({ ownerTier: FREE, collaborations: [collaborationRow({ status: ACTIVE })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await remove(world, id);

      expect(world.row('trainerCollaboration', { id }).status).toBe(REMOVED);
    });

    it("should answer 404 collaborator.notFound for another owner's collaboration and leave it ACTIVE", async () => {
      const world = seedCollaboratorWorld({ collaborations: [collaborationRow({ ownerTrainerId: OTHER_OWNER_TRAINER_ID })] });
      const [{ id }] = world.rows('trainerCollaboration');

      await expect(remove(world, id)).rejects.toMatchObject({ httpStatus: 404, messageCode: CollaboratorMessageCode.NOT_FOUND });
      expect(world.row('trainerCollaboration', { id }).status).toBe(ACTIVE);
    });
  });
});
