import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from, and of the invite email double.
const state = vi.hoisted(() => ({ world: null, sendInvite: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));
vi.mock('../../src/config/email-handler.js', async (importOriginal) => {
  const original = (await importOriginal()).default;
  return {
    default: new Proxy(original, {
      get: (target, property) => (property === 'sendCollaboratorInviteEmail' ? (...args) => state.sendInvite(...args) : target[property]),
    }),
  };
});

import { setupApp } from '../helpers/setup-app.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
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
  OWNER_EMAIL,
  OWNER_NAME,
  COLLABORATOR_EMAIL,
  NEW_EMAIL,
  inviteTokenFrom,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const PREVIEW_URL = '/collaborator-invites/preview';
const STUDENTS_VIEW = permissionsWith({ [CollaboratorArea.STUDENTS]: CollaboratorLevel.VIEW });

describe('collaborator-invite-route: GET /collaborator-invites/preview (public)', () => {
  let app;

  const preview = (token, headers = {}) =>
    app.inject({ method: 'GET', url: token === undefined ? PREVIEW_URL : `${PREVIEW_URL}?token=${encodeURIComponent(token)}`, headers });
  const ownerInvites = async (email) => {
    const ownerToken = app.jwt.sign({ sub: OWNER_USER_ID, email: OWNER_EMAIL, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
    await app.inject({
      method: 'POST',
      url: '/trainer/collaborators',
      headers: { authorization: `Bearer ${ownerToken}` },
      payload: { email, permissions: STUDENTS_VIEW },
    });
    return inviteTokenFrom(state.sendInvite);
  };

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    state.sendInvite = vi.fn().mockResolvedValue({ data: { id: 'email-id' } });
    state.world = seedCollaboratorWorld();
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
  });

  it('should answer 200 { ownerName, emailMasked, accountExists, status } without authentication', async () => {
    const token = await ownerInvites(COLLABORATOR_EMAIL);

    const res = await preview(token);

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ownerName: OWNER_NAME, emailMasked: expect.any(String), accountExists: true, status: CollaborationStatus.PENDING });
    expect(res.json().emailMasked).not.toBe(COLLABORATOR_EMAIL);
  });

  it('should answer accountExists false for an email without an account', async () => {
    const token = await ownerInvites(NEW_EMAIL);

    expect((await preview(token)).json().accountExists).toBe(false);
  });

  it('should answer 404 collaborator.invite.notFound for an unknown token, in the unified error contract', async () => {
    const res = await preview('never-issued-token');

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ error: expect.any(String), messageCode: CollaboratorMessageCode.INVITE_NOT_FOUND, message: expect.any(String) });
  });

  it('should answer 410 collaborator.invite.expired after the TTL, translated to en-US when asked', async () => {
    const token = await ownerInvites(COLLABORATOR_EMAIL);
    vi.setSystemTime(new Date(NOW.getTime() + COLLABORATOR_INVITE_TTL_MS + MINUTE_MS));

    const res = await preview(token, { 'app-language': 'en-US' });

    expect(res.statusCode).toBe(410);
    expect(res.json()).toMatchObject({
      messageCode: CollaboratorMessageCode.INVITE_EXPIRED,
      message: enUS.errors[CollaboratorMessageCode.INVITE_EXPIRED],
    });
  });

  it('should answer 400 validation.failed without a token', async () => {
    const res = await preview(undefined);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
  });
});
