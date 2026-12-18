import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holder of the in-memory world the mocked database client reads from.
const state = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', () => ({
  prisma: new Proxy({}, { get: (_target, property) => state.world?.prisma[property] }),
}));

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, getBillingMonth } from '../../src/constants/platform-plan.js';
import { CollaboratorArea, CollaboratorLevel, CollaboratorMessageCode, COLLABORATION_HEADER } from '../../src/constants/collaborator.js';
import { textResponse } from '../helpers/ai-engine-fixtures.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OWNER_EMAIL,
  COLLABORATOR_USER_ID,
  COLLABORATOR_TRAINER_ID,
  COLLABORATOR_EMAIL,
  collaborationRow,
  permissionsWith,
  seedCollaboratorWorld,
  settle,
} from '../helpers/collaborator-fixtures.js';

const { DIAMOND } = PLATFORM_PLAN_TIERS;
const CHAT_URL = '/trainer/ai/chat';
const CONVERSATIONS_URL = '/trainer/ai/conversations';
const MESSAGE = 'Monte um treino de pernas';
const REPLY = 'Comece pelo agachamento.';
const DIAMOND_AI_TRAINER_CAP = 1000;
const AI_EDIT = permissionsWith({
  [CollaboratorArea.AI]: CollaboratorLevel.EDIT,
  [CollaboratorArea.STUDENTS]: CollaboratorLevel.EDIT,
  [CollaboratorArea.LIBRARY]: CollaboratorLevel.EDIT,
  [CollaboratorArea.ANAMNESES]: CollaboratorLevel.VIEW,
});

// Builds the injected LLM provider double.
function createProvider() {
  return { chat: vi.fn(), chatStream: vi.fn(), buildToolResultMessages: vi.fn() };
}

describe('iArnold while a collaborator acts for the owner (ai: edit)', () => {
  const provider = createProvider();
  let app;

  const tokenFor = (userId, email) => app.jwt.sign({ sub: userId, email, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const collaboratorAuth = () => ({ authorization: `Bearer ${tokenFor(COLLABORATOR_USER_ID, COLLABORATOR_EMAIL)}` });
  const ownerAuth = () => ({ authorization: `Bearer ${tokenFor(OWNER_USER_ID, OWNER_EMAIL)}` });
  const collaborationId = () => state.world.row('trainerCollaboration', { collaboratorUserId: COLLABORATOR_USER_ID }).id;
  const actingHeaders = () => ({ ...collaboratorAuth(), [COLLABORATION_HEADER]: collaborationId() });
  const chatActing = () => app.inject({ method: 'POST', url: CHAT_URL, headers: actingHeaders(), payload: { message: MESSAGE } });
  const listConversations = (headers) => app.inject({ method: 'GET', url: CONVERSATIONS_URL, headers });

  const seedWorld = () => {
    state.world = seedCollaboratorWorld({
      ownerTier: DIAMOND,
      collaboratorIsTrainer: true,
      collaborations: [collaborationRow({ permissions: AI_EDIT })],
      extra: {
        aiConversation: [
          { userId: OWNER_USER_ID, title: 'Conversa da dona', createdAt: new Date(NOW.getTime() - 60 * MINUTE_MS) },
          { userId: COLLABORATOR_USER_ID, title: 'Conversa pessoal da colaboradora', createdAt: new Date(NOW.getTime() - 30 * MINUTE_MS) },
        ],
      },
    });
  };
  const titlesOf = (res) => res.json().map((conversation) => conversation.title);

  beforeAll(async () => {
    app = await setupApp({ logger: false, llmProvider: provider });
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    provider.chat.mockResolvedValue(textResponse(REPLY));
    seedWorld();
  });

  afterEach(async () => {
    await settle();
    vi.useRealTimers();
  });

  it("should answer the chat on the owner's DIAMOND plan although the collaborator's own trainer profile is FREE", async () => {
    const res = await chatActing();

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ message: REPLY });
  });

  it('should create the conversation for the collaborator (the real person), not for the owner', async () => {
    const res = await chatActing();

    const conversation = state.world.row('aiConversation', { id: res.json().conversationId });
    expect(conversation.userId).toBe(COLLABORATOR_USER_ID);
  });

  it("should count the message on the owner's trainer, never on the collaborator's own", async () => {
    await chatActing();

    expect(state.world.rows('aiMessageEvent', { trainerId: OWNER_TRAINER_ID })).toHaveLength(1);
    expect(state.world.rows('aiMessageEvent', { trainerId: COLLABORATOR_TRAINER_ID })).toHaveLength(0);
  });

  it("should be refused by the owner's AI caps (403 AI_ACTIONS_EXCEEDED) once the owner used them up", async () => {
    for (let index = 0; index < DIAMOND_AI_TRAINER_CAP; index += 1) {
      state.world.insert('aiUsageEvent', { trainerId: OWNER_TRAINER_ID, studentId: null, action: 'create_protocol', billingMonth: getBillingMonth() });
    }

    const res = await chatActing();

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ error: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.code, messageCode: PLATFORM_PLAN_ERRORS.AI_ACTIONS_EXCEEDED.messageCode });
  });

  it('should store the collaboration on the conversation started while acting (AiConversation.collaborationId)', async () => {
    const res = await chatActing();

    expect(state.world.row('aiConversation', { id: res.json().conversationId }).collaborationId).toBe(collaborationId());
  });

  it('should store collaborationId null on a conversation the owner starts on their own account', async () => {
    const res = await app.inject({ method: 'POST', url: CHAT_URL, headers: ownerAuth(), payload: { message: MESSAGE } });

    const conversation = state.world.row('aiConversation', { id: res.json().conversationId });
    expect(conversation).toMatchObject({ userId: OWNER_USER_ID, collaborationId: null });
  });

  it('should answer 404 to the collaborator opening, on their own profile, a conversation started while acting', async () => {
    const started = await chatActing();

    const res = await app.inject({ method: 'GET', url: `${CONVERSATIONS_URL}/${started.json().conversationId}`, headers: collaboratorAuth() });

    expect(res.statusCode).toBe(404);
  });

  it('should list, while acting, only the conversations started while acting for this owner', async () => {
    await chatActing();

    const res = await listConversations(actingHeaders());

    expect(res.statusCode).toBe(200);
    expect(titlesOf(res)).toEqual([MESSAGE]);
  });

  it('should not show the conversations started while acting to the owner', async () => {
    await chatActing();

    const res = await listConversations(ownerAuth());

    expect(titlesOf(res)).toEqual(['Conversa da dona']);
  });

  it("should not mix the conversations started while acting into the collaborator's own profile", async () => {
    await chatActing();

    const res = await listConversations(collaboratorAuth());

    expect(titlesOf(res)).toEqual(['Conversa pessoal da colaboradora']);
  });

  it("should answer 404 to an acting collaborator opening the owner's conversation", async () => {
    const ownerConversation = state.world.row('aiConversation', { userId: OWNER_USER_ID });

    const res = await app.inject({ method: 'GET', url: `${CONVERSATIONS_URL}/${ownerConversation.id}`, headers: actingHeaders() });

    expect(res.statusCode).toBe(404);
  });

  it('should refuse iArnold with ai: none (403 collaborator.permissionDenied)', async () => {
    state.world = seedCollaboratorWorld({ ownerTier: DIAMOND, collaboratorIsTrainer: true, collaborations: [collaborationRow()] });

    const res = await chatActing();

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ messageCode: CollaboratorMessageCode.PERMISSION_DENIED });
    expect(provider.chat).not.toHaveBeenCalled();
  });
});
