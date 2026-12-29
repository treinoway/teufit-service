import 'dotenv/config';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { prisma } from '../../src/db.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { normalizePhone } from '../../src/helpers/phone.js';

/**
 * The migration that adds users.phone also copies, once, every legacy socials_networks.whatsapp that normalizes
 * under the rules of normalizePhone (src/helpers/phone.js) into users.phone, only where phone is still null.
 *
 * Contract for the implementer:
 * - the migration directory name ends with `_add_user_phone` (its timestamp stays free);
 * - its migration.sql holds the backfill between a line `-- backfill:phone:start` and a line `-- backfill:phone:end`;
 * - that block is plain SQL that can run again on a migrated database without changing anything already set.
 *
 * The block is replayed here on the worker database (already migrated) over seeded legacy rows.
 */

const MIGRATION_SUFFIX = '_add_user_phone';
const BACKFILL_START = '-- backfill:phone:start';
const BACKFILL_END = '-- backfill:phone:end';
const MIGRATIONS_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prisma/migrations');

const ALREADY_SET_PHONE = '+5511977776666';
const MANUALLY_SET_PHONE = '+5511966665555';
const NO_SOCIALS_ROW = Symbol('no socials row');

const LEGACY_CASES = [
  { key: 'masked', whatsapp: '(11) 99999-8888', expected: '+5511999998888' },
  { key: 'bareDigits', whatsapp: '11999998888', expected: '+5511999998888' },
  { key: 'landline', whatsapp: '1133334444', expected: '+551133334444' },
  { key: 'trunkZero', whatsapp: '011999998888', expected: '+5511999998888' },
  { key: 'international', whatsapp: '+351912345678', expected: '+351912345678' },
  { key: 'internationalSpaced', whatsapp: '+351 912 345 678', expected: '+351912345678' },
  { key: 'truncated', whatsapp: '+55119', expected: null },
  { key: 'letters', whatsapp: 'abc', expected: null },
  { key: 'empty', whatsapp: '', expected: null },
  { key: 'nullWhatsapp', whatsapp: null, expected: null },
  { key: 'noSocials', whatsapp: NO_SOCIALS_ROW, expected: null },
];

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

// Name of the migration directory that adds users.phone, or undefined when it does not exist yet
function findPhoneMigration() {
  return readdirSync(MIGRATIONS_DIRECTORY, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith(MIGRATION_SUFFIX))
    .map((entry) => entry.name)[0];
}

// SQL between the backfill markers of the migration, or null when the markers are missing
function readBackfillSql(migrationName) {
  const sql = readFileSync(path.join(MIGRATIONS_DIRECTORY, migrationName, 'migration.sql'), 'utf8');
  const start = sql.indexOf(BACKFILL_START);
  const end = sql.indexOf(BACKFILL_END);
  if (start === -1 || end === -1 || end < start) return null;
  return sql.slice(start + BACKFILL_START.length, end).trim();
}

// Runs a SQL script on a fresh connection to the worker database
async function runSql(sql) {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// Creates a legacy user (phone null) with the given socials whatsapp, or without a socials row
async function seedLegacyUser(key, whatsapp, phone = null) {
  const socials = whatsapp === NO_SOCIALS_ROW ? undefined : { create: { whatsapp } };
  const user = await prisma.user.create({
    data: { email: `phone-backfill-${key}@example.com`, roles: [], phone, ...(socials && { socials }) },
    select: { id: true },
  });
  return user.id;
}

// Stored phone of a user
async function phoneOf(userId) {
  return (await prisma.user.findUnique({ where: { id: userId }, select: { phone: true } })).phone;
}

e2eDescribe('e2e: migration — one-time copy of legacy socials.whatsapp into users.phone', () => {
  let backfillSql;
  let userIds;
  let alreadySetId;

  beforeAll(() => {
    const migrationName = findPhoneMigration();
    expect(migrationName, `no migration directory ends with ${MIGRATION_SUFFIX}`).toBeDefined();
    backfillSql = readBackfillSql(migrationName);
    expect(backfillSql, `migration.sql has no ${BACKFILL_START} ... ${BACKFILL_END} block`).toBeTruthy();
  });

  beforeEach(async () => {
    await cleanDatabase();
    userIds = {};
    for (const { key, whatsapp } of LEGACY_CASES) {
      userIds[key] = await seedLegacyUser(key, whatsapp);
    }
    alreadySetId = await seedLegacyUser('alreadySet', '(11) 99999-8888', ALREADY_SET_PHONE);
  });

  it.each(LEGACY_CASES.map((legacyCase) => [legacyCase.key, legacyCase]))(
    'should set the phone of the %s legacy user to the normalized whatsapp (or leave it null)',
    async (_key, { key, expected }) => {
      await runSql(backfillSql);

      expect(await phoneOf(userIds[key])).toBe(expected);
    },
  );

  it('should copy exactly what normalizePhone answers for each legacy whatsapp', async () => {
    await runSql(backfillSql);

    for (const { key, whatsapp } of LEGACY_CASES) {
      const expected = whatsapp === NO_SOCIALS_ROW ? null : normalizePhone(whatsapp);
      expect({ key, phone: await phoneOf(userIds[key]) }).toEqual({ key, phone: expected });
    }
  });

  it('should keep a phone that is already set', async () => {
    await runSql(backfillSql);

    expect(await phoneOf(alreadySetId)).toBe(ALREADY_SET_PHONE);
  });

  it('should be safe to run again without overwriting phones set after the first run', async () => {
    await runSql(backfillSql);
    await prisma.user.update({ where: { id: userIds.masked }, data: { phone: MANUALLY_SET_PHONE } });

    await runSql(backfillSql);

    expect(await phoneOf(userIds.masked)).toBe(MANUALLY_SET_PHONE);
    expect(await phoneOf(alreadySetId)).toBe(ALREADY_SET_PHONE);
    expect(await phoneOf(userIds.truncated)).toBeNull();
  });
});
