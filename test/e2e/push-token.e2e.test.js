import 'dotenv/config';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { PushPlatform } from '../../src/constants/consistency-ranking.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const URL = '/me/push-tokens';

let counter = 0;

e2eDescribe('push tokens', () => {
  let app;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  async function createUser() {
    counter += 1;
    const user = await prisma.user.create({ data: { email: `e2e+push-${Date.now()}-${counter}@example.com`, roles: [] } });
    const token = app.jwt.sign({ sub: user.id, email: user.email, roles: user.roles, status: user.status });
    return { id: user.id, headers: { authorization: `Bearer ${token}` } };
  }

  it('GAM-34 registers the token of the logged student', async () => {
    const ana = await createUser();
    const bruno = await createUser();

    const registered = await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: 'device-1', platform: PushPlatform.IOS } });
    expect(registered.statusCode).toBe(204);
    expect(await prisma.pushToken.findMany({ select: { userId: true, token: true, platform: true } })).toEqual([
      { userId: ana.id, token: 'device-1', platform: PushPlatform.IOS },
    ]);

    const again = await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: 'device-1', platform: PushPlatform.IOS } });
    expect(again.statusCode).toBe(204);
    expect(await prisma.pushToken.count()).toBe(1);

    const moved = await app.inject({ method: 'POST', url: URL, headers: bruno.headers, payload: { token: 'device-1', platform: PushPlatform.ANDROID } });
    expect(moved.statusCode).toBe(204);
    expect(await prisma.pushToken.findMany({ select: { userId: true, token: true, platform: true } })).toEqual([
      { userId: bruno.id, token: 'device-1', platform: PushPlatform.ANDROID },
    ]);
  });

  it('GAM-34 refuses an anonymous call and an unknown platform', async () => {
    const ana = await createUser();

    const anonymous = await app.inject({ method: 'POST', url: URL, payload: { token: 'device-1', platform: PushPlatform.IOS } });
    const badPlatform = await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: 'device-1', platform: 'web' } });
    const noToken = await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: '', platform: PushPlatform.IOS } });

    expect(anonymous.statusCode).toBe(401);
    expect(badPlatform.statusCode).toBe(400);
    expect(badPlatform.json()).toEqual(expect.objectContaining({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' }));
    expect(noToken.statusCode).toBe(400);
    expect(await prisma.pushToken.count()).toBe(0);
  });

  it('GAM-35 removes the token on logout', async () => {
    const ana = await createUser();
    const bruno = await createUser();
    await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: 'device-1', platform: PushPlatform.IOS } });
    await app.inject({ method: 'POST', url: URL, headers: ana.headers, payload: { token: 'device-2', platform: PushPlatform.IOS } });
    await app.inject({ method: 'POST', url: URL, headers: bruno.headers, payload: { token: 'device-3', platform: PushPlatform.ANDROID } });

    const removed = await app.inject({ method: 'DELETE', url: URL, headers: ana.headers, payload: { token: 'device-1' } });
    const someoneElse = await app.inject({ method: 'DELETE', url: URL, headers: ana.headers, payload: { token: 'device-3' } });
    const anonymous = await app.inject({ method: 'DELETE', url: URL, payload: { token: 'device-2' } });

    expect(removed.statusCode).toBe(204);
    expect(someoneElse.statusCode).toBe(204);
    expect(anonymous.statusCode).toBe(401);
    const left = await prisma.pushToken.findMany({ select: { userId: true, token: true }, orderBy: { token: 'asc' } });
    expect(left).toEqual([
      { userId: ana.id, token: 'device-2' },
      { userId: bruno.id, token: 'device-3' },
    ]);
  });
});
