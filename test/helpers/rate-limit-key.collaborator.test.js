import { describe, it, expect } from 'vitest';
import { globalRateLimitKey, userRateLimitKey } from '../../src/helpers/rate-limit-key.js';

const OWNER_USER_ID = '11111111-1111-4111-8111-111111111111';
const ACTOR_USER_ID = '22222222-1111-4222-8222-222222222222';
const CLIENT_IP = '10.0.0.7';
const NAMESPACE = 'ai';

// Builds the request of a collaborator acting for an owner: request.user is the owner, request.actor the real person.
function actingRequest() {
  return { user: { id: OWNER_USER_ID }, actor: { id: ACTOR_USER_ID, email: 'beatriz@example.com' }, ip: CLIENT_IP };
}

describe('rate-limit-key while a collaborator acts for an owner', () => {
  it('should key the global limit by the actor, not by the owner', () => {
    expect(globalRateLimitKey(actingRequest())).toBe(`user:${ACTOR_USER_ID}`);
  });

  it('should key a per-route limit by the actor, not by the owner', () => {
    expect(userRateLimitKey(NAMESPACE)(actingRequest())).toBe(`${NAMESPACE}:${ACTOR_USER_ID}`);
  });

  it('should keep keying by the user when nobody acts for someone else', () => {
    const request = { user: { id: OWNER_USER_ID }, ip: CLIENT_IP };

    expect(globalRateLimitKey(request)).toBe(`user:${OWNER_USER_ID}`);
    expect(userRateLimitKey(NAMESPACE)(request)).toBe(`${NAMESPACE}:${OWNER_USER_ID}`);
  });
});
