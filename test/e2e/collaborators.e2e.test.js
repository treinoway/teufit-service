import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { prisma } from '../../src/db.js';
import emailHandler from '../../src/config/email-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';
import { linkStudentByInvite } from '../helpers/link-student.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { createUser, auth, uniqueEmail } from '../helpers/nutrition-e2e.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import {
  CollaborationStatus,
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const { DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { STUDENTS } = CollaboratorArea;
const { VIEW, EDIT } = CollaboratorLevel;
const PASSWORD = 'StrongPassw0rd!';
const INVITE_LINK = /\/colaborar\?token=([^"&\s\\]+)/;
const UNIQUE_VIOLATION_CODE = 'P2002';
const HTTP = Object.freeze({ OK: 200, CREATED: 201, NO_CONTENT: 204, FORBIDDEN: 403, CONFLICT: 409 });
const POLL_INTERVAL_MS = 20;
const POLL_TIMEOUT_MS = 3000;
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// Signs up a verified user, makes them a trainer and gives them `tier`: { userId, trainerId, accessToken, email }.
async function createOwner(app, tier) {
  const email = uniqueEmail('owner');
  const signup = await signupVerified(app, { payload: { email, password: PASSWORD } });
  expect(signup.statusCode).toBe(HTTP.CREATED);
  const { user: { id: userId }, token } = signup.json();
  const become = await app.inject({ method: 'PATCH', url: '/become-trainer', headers: auth(token.accessToken) });
  expect(become.statusCode).toBe(HTTP.OK);
  const { id: trainerId } = await prisma.trainer.findUnique({ where: { userId }, select: { id: true } });
  await provisionTrainerPlan(trainerId, tier);
  return { userId, trainerId, accessToken: become.json().token.accessToken, email };
}

// Raw invite token carried by the link of the last collaborator invite email sent.
function lastInviteToken(sendSpy) {
  const match = INVITE_LINK.exec(JSON.stringify(sendSpy.mock.calls.at(-1)));
  return match ? decodeURIComponent(match[1]) : null;
}

// Polls `read` until it answers something truthy (activity rows are written after the response).
async function waitFor(read) {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
  return read();
}

// Asserts the unified error contract with the given status and messageCode.
function expectError(res, status, messageCode) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json()).toMatchObject({ error: expect.any(String), messageCode, message: expect.any(String) });
  expect(res.json()).toHaveProperty('details');
}

e2eDescribe('e2e: collaborators (invite, accept, act, permissions, removal)', () => {
  let app;
  let inviteEmailSpy;

  const invite = (owner, email, permissions) =>
    app.inject({ method: 'POST', url: '/trainer/collaborators', headers: auth(owner.accessToken), payload: { email, permissions } });
  const acting = (collaborator, collaborationId, { method = 'GET', url, payload }) =>
    app.inject({ method, url, payload, headers: { ...auth(collaborator.accessToken), [COLLABORATION_HEADER]: collaborationId } });
  const activityOf = async (owner, collaborationId) => {
    const res = await app.inject({ method: 'GET', url: `/trainer/collaborators/${collaborationId}/activity`, headers: auth(owner.accessToken) });
    expect(res.statusCode, res.body).toBe(HTTP.OK);
    return res.json().items;
  };
  const waitForAction = (owner, collaborationId, statusCode) =>
    waitFor(async () => (await activityOf(owner, collaborationId)).find((item) => item.kind === CollaboratorActivityKind.ACTION && item.statusCode === statusCode));

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    inviteEmailSpy = vi.spyOn(emailHandler, 'sendCollaboratorInviteEmail').mockResolvedValue({ data: { id: 'email-id' } });
    vi.spyOn(emailHandler, 'sendStudentInviteEmail').mockResolvedValue({ data: { id: 'email-id' } });
    vi.spyOn(emailHandler, 'sendExistingUserStudentInviteEmail').mockResolvedValue({ data: { id: 'email-id' } });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should run invite → preview → accept → act → deny → edit → act → remove over HTTP', async () => {
    const owner = await createOwner(app, DIAMOND);
    const collaborator = await createUser(app, 'collaborator');
    const student = await createUser(app, 'student');
    await linkStudentByInvite(app, { trainerToken: owner.accessToken, email: student.email });

    const created = await invite(owner, collaborator.email, { [STUDENTS]: VIEW });
    expect(created.statusCode, created.body).toBe(HTTP.CREATED);
    expect(created.json()).toMatchObject({ email: collaborator.email, status: CollaborationStatus.PENDING });
    const collaborationId = created.json().id;
    const token = lastInviteToken(inviteEmailSpy);
    expect(token).toEqual(expect.any(String));

    const preview = await app.inject({ method: 'GET', url: `/collaborator-invites/preview?token=${encodeURIComponent(token)}` });
    expect(preview.statusCode, preview.body).toBe(HTTP.OK);
    expect(preview.json()).toMatchObject({ accountExists: true, status: CollaborationStatus.PENDING });

    const accepted = await app.inject({ method: 'POST', url: '/my/collaborations/accept', headers: auth(collaborator.accessToken), payload: { token } });
    expect(accepted.statusCode, accepted.body).toBe(HTTP.OK);
    expect(accepted.json()).toMatchObject({ id: collaborationId, status: CollaborationStatus.ACTIVE });

    const students = await acting(collaborator, collaborationId, { url: '/trainer/students' });
    expect(students.statusCode, students.body).toBe(HTTP.OK);
    expect(students.json().map((item) => item.email)).toContain(student.email);

    const writePayload = { email: uniqueEmail('new-student') };
    const denied = await acting(collaborator, collaborationId, { method: 'POST', url: '/trainer/student-invites', payload: writePayload });
    expectError(denied, HTTP.FORBIDDEN, CollaboratorMessageCode.PERMISSION_DENIED);
    expect(denied.json().details).toEqual({ area: STUDENTS, required: EDIT });

    const deniedItem = await waitForAction(owner, collaborationId, HTTP.FORBIDDEN);
    expect(deniedItem).toMatchObject({ area: STUDENTS, verb: CollaboratorActivityVerb.CREATE, actionLabel: expect.any(String) });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/trainer/collaborators/${collaborationId}`,
      headers: auth(owner.accessToken),
      payload: { permissions: { [STUDENTS]: EDIT } },
    });
    expect(patched.statusCode, patched.body).toBe(HTTP.OK);
    expect(patched.json().permissions[STUDENTS]).toBe(EDIT);

    const written = await acting(collaborator, collaborationId, { method: 'POST', url: '/trainer/student-invites', payload: writePayload });
    expect(written.statusCode, written.body).toBe(HTTP.CREATED);
    const writtenItem = await waitForAction(owner, collaborationId, HTTP.CREATED);
    expect(writtenItem).toMatchObject({ area: STUDENTS, verb: CollaboratorActivityVerb.CREATE });
    const ownerInvite = await prisma.studentInvite.findFirst({ where: { email: writePayload.email }, select: { trainerId: true } });
    expect(ownerInvite).toEqual({ trainerId: owner.trainerId });

    const removed = await app.inject({ method: 'DELETE', url: `/trainer/collaborators/${collaborationId}`, headers: auth(owner.accessToken) });
    expect(removed.statusCode, removed.body).toBe(HTTP.NO_CONTENT);

    const afterRemoval = await acting(collaborator, collaborationId, { url: '/trainer/students' });
    expectError(afterRemoval, HTTP.FORBIDDEN, CollaboratorMessageCode.ACCESS_DENIED);
  });

  it('should let an unverified collaborator accept by the emailed token but not by id, leaving the email unverified', async () => {
    const owner = await createOwner(app, DIAMOND);
    const collaborator = await createUser(app, 'collaborator');
    await prisma.account.updateMany({ where: { userId: collaborator.userId }, data: { verifiedAt: null } });
    const created = await invite(owner, collaborator.email, { [STUDENTS]: VIEW });
    expect(created.statusCode, created.body).toBe(HTTP.CREATED);
    const collaborationId = created.json().id;
    const token = lastInviteToken(inviteEmailSpy);

    const byId = await app.inject({ method: 'POST', url: `/my/collaborations/${collaborationId}/accept`, headers: auth(collaborator.accessToken), payload: {} });
    expectError(byId, HTTP.FORBIDDEN, CollaboratorMessageCode.INVITE_EMAIL_NOT_VERIFIED);

    const byToken = await app.inject({ method: 'POST', url: '/my/collaborations/accept', headers: auth(collaborator.accessToken), payload: { token } });
    expect(byToken.statusCode, byToken.body).toBe(HTTP.OK);
    expect(byToken.json()).toMatchObject({ id: collaborationId, status: CollaborationStatus.ACTIVE });

    const verified = await prisma.account.count({ where: { userId: collaborator.userId, verifiedAt: { not: null } } });
    expect(verified).toBe(0);
  });

  it('should let a BETA owner invite a collaborator', async () => {
    const owner = await createOwner(app, BETA);
    const collaborator = await createUser(app, 'collaborator');

    const created = await invite(owner, collaborator.email, { [STUDENTS]: VIEW });

    expect(created.statusCode, created.body).toBe(HTTP.CREATED);
    expect(created.json()).toMatchObject({ status: CollaborationStatus.PENDING });
  });

  describe('partial unique index on (owner, lower(email)) while PENDING or ACTIVE', () => {
    it('should answer 409 collaborator.invite.alreadyExists to a second pending invite of the same email in another case', async () => {
      const owner = await createOwner(app, DIAMOND);
      const email = uniqueEmail('same-person');
      const first = await invite(owner, email, { [STUDENTS]: VIEW });
      expect(first.statusCode, first.body).toBe(HTTP.CREATED);

      const second = await invite(owner, email.toUpperCase(), { [STUDENTS]: VIEW });

      expectError(second, HTTP.CONFLICT, CollaboratorMessageCode.INVITE_ALREADY_EXISTS);
    });

    it('should reject at the database a second live row whose email differs only in case', async () => {
      const owner = await createOwner(app, DIAMOND);
      const email = uniqueEmail('same-person');
      const first = await invite(owner, email, { [STUDENTS]: VIEW });
      expect(first.statusCode, first.body).toBe(HTTP.CREATED);

      const duplicate = prisma.trainerCollaboration.create({
        data: {
          ownerTrainerId: owner.trainerId,
          email: email.toUpperCase(),
          status: CollaborationStatus.PENDING,
          expiresAt: new Date(Date.now() + ONE_WEEK_MS),
        },
      });

      await expect(duplicate).rejects.toMatchObject({ code: UNIQUE_VIOLATION_CODE });
    });

    it('should accept an ended row of the same email next to the live one', async () => {
      const owner = await createOwner(app, DIAMOND);
      const email = uniqueEmail('same-person');
      await invite(owner, email, { [STUDENTS]: VIEW });

      const ended = await prisma.trainerCollaboration.create({
        data: {
          ownerTrainerId: owner.trainerId,
          email: email.toUpperCase(),
          status: CollaborationStatus.REVOKED,
          expiresAt: new Date(Date.now() + ONE_WEEK_MS),
        },
      });

      expect(ended.status).toBe(CollaborationStatus.REVOKED);
    });
  });

  describe('AiConversation rows of a collaboration (ON DELETE CASCADE)', () => {
    it('should delete the iArnold conversations of a collaboration when the collaboration row is deleted', async () => {
      const owner = await createOwner(app, DIAMOND);
      const collaborator = await createUser(app, 'collaborator');
      const created = await invite(owner, collaborator.email, { [STUDENTS]: VIEW });
      expect(created.statusCode, created.body).toBe(HTTP.CREATED);
      const collaborationId = created.json().id;
      const accepted = await app.inject({ method: 'POST', url: `/my/collaborations/${collaborationId}/accept`, headers: auth(collaborator.accessToken) });
      expect(accepted.statusCode, accepted.body).toBe(HTTP.OK);
      const conversation = await prisma.aiConversation.create({ data: { userId: collaborator.userId, collaborationId } });
      const ownConversation = await prisma.aiConversation.create({ data: { userId: collaborator.userId } });

      await prisma.trainerCollaboration.delete({ where: { id: collaborationId } });

      expect(await prisma.aiConversation.findUnique({ where: { id: conversation.id } })).toBeNull();
      expect(await prisma.aiConversation.findUnique({ where: { id: ownConversation.id } })).not.toBeNull();
    });
  });
});
