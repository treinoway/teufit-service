import { describe, it, expect } from 'vitest';
import { deleteInvalid, registerToken, removeToken, tokensFor } from '../../src/services/push-token-service.js';
import { PushPlatform } from '../../src/constants/consistency-ranking.js';

const ANA = 'user-ana';
const BRUNO = 'user-bruno';
const NOW = new Date('2026-12-20T18:00:00Z');
const LATER = new Date('2026-12-21T09:00:00Z');

// In-memory push_tokens table answering the Prisma calls the service makes
function createPrisma(rows = []) {
  const table = rows.map((row) => ({ ...row }));
  const matches = (row, where) => Object.entries(where).every(([field, condition]) =>
    condition && typeof condition === 'object' && 'in' in condition ? condition.in.includes(row[field]) : row[field] === condition);
  const remove = (where) => {
    const before = table.length;
    for (let index = table.length - 1; index >= 0; index -= 1) if (matches(table[index], where)) table.splice(index, 1);
    return { count: before - table.length };
  };
  return {
    table,
    pushToken: {
      upsert: async ({ where, create, update }) => {
        const existing = table.find((row) => row.token === where.token);
        if (existing) return Object.assign(existing, update);
        const created = { id: `id-${table.length + 1}`, ...create };
        table.push(created);
        return created;
      },
      deleteMany: async ({ where }) => remove(where),
      findMany: async ({ where }) => table.filter((row) => matches(row, where)),
    },
  };
}

describe('registerToken', () => {
  it('GAM-34 stores the device token and moves it to the new owner', async () => {
    const prisma = createPrisma();

    await registerToken(prisma, ANA, { token: 'device-1', platform: PushPlatform.IOS }, NOW);
    expect(prisma.table).toEqual([
      expect.objectContaining({ userId: ANA, token: 'device-1', platform: PushPlatform.IOS, lastSeenAt: NOW }),
    ]);

    await registerToken(prisma, BRUNO, { token: 'device-1', platform: PushPlatform.IOS }, LATER);
    expect(prisma.table).toHaveLength(1);
    expect(prisma.table[0]).toEqual(expect.objectContaining({ userId: BRUNO, token: 'device-1', lastSeenAt: LATER }));
  });

  it('GAM-34 keeps one row per device when the same user registers again', async () => {
    const prisma = createPrisma();

    await registerToken(prisma, ANA, { token: 'device-1', platform: PushPlatform.ANDROID }, NOW);
    await registerToken(prisma, ANA, { token: 'device-1', platform: PushPlatform.ANDROID }, LATER);
    await registerToken(prisma, ANA, { token: 'device-2', platform: PushPlatform.IOS }, LATER);

    expect(prisma.table.map((row) => [row.userId, row.token])).toEqual([[ANA, 'device-1'], [ANA, 'device-2']]);
    expect(prisma.table[0].lastSeenAt).toEqual(LATER);
  });
});

describe('removeToken', () => {
  it('GAM-35 deletes the device token of the user', async () => {
    const prisma = createPrisma([
      { id: '1', userId: ANA, token: 'device-1', platform: PushPlatform.IOS, lastSeenAt: NOW },
      { id: '2', userId: ANA, token: 'device-2', platform: PushPlatform.IOS, lastSeenAt: NOW },
      { id: '3', userId: BRUNO, token: 'device-3', platform: PushPlatform.IOS, lastSeenAt: NOW },
    ]);

    await removeToken(prisma, ANA, 'device-1');
    await removeToken(prisma, ANA, 'device-3');

    expect(prisma.table.map((row) => row.token)).toEqual(['device-2', 'device-3']);
  });
});

describe('tokensFor', () => {
  it('GAM-34 groups the device tokens by user', async () => {
    const prisma = createPrisma([
      { id: '1', userId: ANA, token: 'device-1' },
      { id: '2', userId: ANA, token: 'device-2' },
      { id: '3', userId: BRUNO, token: 'device-3' },
      { id: '4', userId: 'user-other', token: 'device-4' },
    ]);

    const tokens = await tokensFor(prisma, [ANA, BRUNO, 'user-none']);

    expect(tokens.get(ANA)).toEqual(['device-1', 'device-2']);
    expect(tokens.get(BRUNO)).toEqual(['device-3']);
    expect(tokens.get('user-none')).toBeUndefined();
    expect(tokens.has('user-other')).toBe(false);
  });
});

describe('deleteInvalid', () => {
  it('GAM-36 deletes a token FCM refused, whoever owns it', async () => {
    const prisma = createPrisma([
      { id: '1', userId: ANA, token: 'device-1' },
      { id: '2', userId: BRUNO, token: 'device-2' },
    ]);

    await deleteInvalid(prisma, 'device-2');

    expect(prisma.table.map((row) => row.token)).toEqual(['device-1']);
  });
});
