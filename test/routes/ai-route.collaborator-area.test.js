import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { aiRoutes } from '../../api/routes/ai-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureRoutes, captureCollaboratorTagTable, routeConfig, areaTag } from '../helpers/collaborator-route-tags.js';

const { AI } = CollaboratorArea;
const AI_AREA = areaTag(AI);
const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR_USER_ID = '22222222-1111-4222-8222-222222222222';
const AI_KEY_PREFIX = 'ai';
const CHAT_ROUTES = [
  ['POST', '/trainer/ai/chat'],
  ['POST', '/trainer/ai/chat/stream'],
];

const EXPECTED_TAGS = {
  'POST /trainer/ai/chat': AI_AREA,
  'POST /trainer/ai/chat/stream': AI_AREA,
  'GET /trainer/ai/conversations': AI_AREA,
  'GET /trainer/ai/conversations/:conversationId': AI_AREA,
  'DELETE /trainer/ai/conversations/:conversationId': AI_AREA,
};

describe('ai-route: collaborator area of each trainer route (ai, iArnold)', () => {
  let table;
  let routes;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(aiRoutes);
    routes = await captureRoutes(aiRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });

  it.each(CHAT_ROUTES)('should rate-limit %s %s by the collaborator acting, not by the owner', (method, url) => {
    const { keyGenerator } = routeConfig(routes, method, url).rateLimit;
    const actingRequest = { user: { id: OWNER_USER_ID }, actor: { id: ACTOR_USER_ID } };

    expect(keyGenerator(actingRequest)).toBe(`${AI_KEY_PREFIX}:${ACTOR_USER_ID}`);
  });

  it.each(CHAT_ROUTES)('should keep rate-limiting %s %s by the user when nobody acts for someone else', (method, url) => {
    const { keyGenerator } = routeConfig(routes, method, url).rateLimit;

    expect(keyGenerator({ user: { id: OWNER_USER_ID } })).toBe(`${AI_KEY_PREFIX}:${OWNER_USER_ID}`);
  });
});
