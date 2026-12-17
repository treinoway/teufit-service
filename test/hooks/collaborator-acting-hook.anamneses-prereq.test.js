import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify from 'fastify';
import { buildErrorPayload, normalizeError } from '../../src/errors/index.js';
import { createCollaboratorActingHook, createCollaboratorActivityHook } from '../../api/hooks/collaborator-acting-hook.js';
import { UserStatus } from '../../src/constants/user-status.js';
import {
  CollaboratorArea,
  CollaboratorLevel,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  COLLABORATION_HEADER,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  COLLABORATOR_USER_ID,
  COLLABORATOR_EMAIL,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { STUDENTS, LIBRARY, ANAMNESES, AI } = CollaboratorArea;
const { NONE, VIEW, EDIT } = CollaboratorLevel;
const { ACTION } = CollaboratorActivityKind;
const { CREATE } = CollaboratorActivityVerb;
const OK = 200;
const FORBIDDEN = 403;
const AI_CONVERSATIONS_URL = '/trainer/ai/conversations';
const AI_CHAT_URL = '/trainer/ai/chat';
const STORED_WITHOUT_ANAMNESES = permissionsWith({ [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: NONE, [AI]: EDIT });

// Answers a fixed body for the ai routes the hook is exercised against.
function ok() {
  return { ok: true };
}

// Builds a Fastify app with the real error contract, the collaborator signed in, the collaborator hooks and two ai routes.
async function buildApp(world) {
  const app = Fastify({ logger: false });
  app.setErrorHandler((error, request, reply) => {
    const normalized = normalizeError(error, request.language);
    return reply.status(normalized.httpStatus).send(buildErrorPayload(normalized));
  });
  app.addHook('onRequest', async (request) => {
    request.user = { id: COLLABORATOR_USER_ID, email: COLLABORATOR_EMAIL, roles: [], status: UserStatus.ACTIVE };
  });
  app.addHook('onRequest', createCollaboratorActingHook({ prisma: world.prisma }));
  app.addHook('onResponse', createCollaboratorActivityHook({ prisma: world.prisma }));
  app.get(AI_CONVERSATIONS_URL, { config: { collaboratorArea: AI } }, ok);
  app.post(AI_CHAT_URL, { config: { collaboratorArea: AI } }, ok);
  await app.ready();
  return app;
}

describe('collaborator-acting-hook: ai routes refuse a stored ai: edit without anamneses (legacy or raced data)', () => {
  let app;
  let world;

  const setup = async (permissions) => {
    world = seedCollaboratorWorld({ collaborations: [collaborationRow({ permissions })] });
    app = await buildApp(world);
  };
  const acting = (method, url) =>
    app.inject({
      method,
      url,
      payload: method === 'POST' ? {} : undefined,
      headers: { [COLLABORATION_HEADER]: world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id },
    });
  const expectPermissionDenied = (res) => {
    expect(res.statusCode).toBe(FORBIDDEN);
    expect(res.json()).toMatchObject({
      error: expect.any(String),
      messageCode: CollaboratorMessageCode.PERMISSION_DENIED,
      message: expect.any(String),
      details: expect.objectContaining({ area: AI }),
    });
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });

  afterEach(async () => {
    await settle();
    if (app) await app.close();
    app = null;
    vi.useRealTimers();
  });

  it('should answer 403 collaborator.permissionDenied on an ai read with students and library on edit but anamneses none', async () => {
    await setup(STORED_WITHOUT_ANAMNESES);

    expectPermissionDenied(await acting('GET', AI_CONVERSATIONS_URL));
  });

  it('should answer 403 collaborator.permissionDenied on an ai write and log it as a denied attempt', async () => {
    await setup(STORED_WITHOUT_ANAMNESES);

    const res = await acting('POST', AI_CHAT_URL);
    await settle();

    expectPermissionDenied(res);
    expect(world.rows('collaboratorActivity', { kind: ACTION })).toEqual([
      expect.objectContaining({ area: AI, verb: CREATE, routePattern: AI_CHAT_URL, statusCode: FORBIDDEN, actorUserId: COLLABORATOR_USER_ID }),
    ]);
  });

  it.each([
    ['view', VIEW],
    ['edit', EDIT],
  ])('should let the ai routes through with anamneses on %s', async (_label, anamnesesLevel) => {
    await setup(permissionsWith({ [STUDENTS]: EDIT, [LIBRARY]: EDIT, [ANAMNESES]: anamnesesLevel, [AI]: EDIT }));

    expect((await acting('GET', AI_CONVERSATIONS_URL)).statusCode).toBe(OK);
    expect((await acting('POST', AI_CHAT_URL)).statusCode).toBe(OK);
  });
});
