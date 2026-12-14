import 'dotenv/config';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

/**
 * Pro and Platinum merge into Pro: the migration moves every platform subscription that names PLATINUM in its
 * tier, its pending tier or the tier it was upgraded from to PRO, puts PRO in place of PLATINUM in the plan
 * targeting of every app banner (once, even when PRO was already there), and touches nothing else. The PLATINUM
 * value stays in the PlatformPlanTier enum (API contract: enum values are never removed).
 *
 * The scenario runs on its own throwaway database inside the Testcontainers Postgres: every migration BEFORE the
 * one under test is applied, rows are created with raw SQL, then the migration SQL is executed and the result
 * asserted. The migration directory is found by its suffix so its timestamp stays free.
 */

const MIGRATION_SUFFIX = '_merge_platinum_into_pro';
const MIGRATIONS_DIRECTORY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../prisma/migrations');

const FREE = 'FREE';
const STARTER = 'STARTER';
const PRO = 'PRO';
const PLATINUM = 'PLATINUM';
const DIAMOND = 'DIAMOND';
const BETA = 'BETA';
const ACTIVE = 'ACTIVE';
const PAST_DUE = 'PAST_DUE';
const MONTHLY = 'MONTHLY';
const PLATINUM_PRICE = '99.90';
const FOUNDER_PLATINUM_PRICE = '59.90';
const DIAMOND_PRICE = '149.90';
const PAST_DUE_SINCE = new Date('2026-11-10T00:00:00.000Z');
const PERIOD_END = new Date('2027-01-05T12:00:00.000Z');
const UPGRADE_PAYMENT_ID = 'pay_merge_upgrade_1';

const TRAINER_ROLE = 'trainer';
const ADMIN_ROLE = 'admin';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

// Returns the connection string pointing at another database of the same server.
function withDatabaseName(connectionString, databaseName) {
  const url = new URL(connectionString);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

// Runs a SQL script (or a parameterized query) on a fresh connection and returns its rows.
async function runSql(connectionString, sql, params) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query(sql, params);
    return result.rows;
  } finally {
    await client.end();
  }
}

// Lists every migration directory name, sorted.
function listMigrations() {
  return readdirSync(MIGRATIONS_DIRECTORY, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

// Reads the SQL of one migration directory.
function readMigrationSql(migrationName) {
  return readFileSync(path.join(MIGRATIONS_DIRECTORY, migrationName, 'migration.sql'), 'utf8');
}

// Reads the subscription row of one trainer with the columns the migration may touch and the ones it must keep.
async function readSubscription(connectionString, trainerId) {
  const [row] = await runSql(
    connectionString,
    `SELECT tier::text AS tier, pending_tier::text AS pending_tier, upgraded_from_tier::text AS upgraded_from_tier,
            status::text AS status, asaas_subscription_id, price_amount::text AS price_amount,
            upgraded_from_price::text AS upgraded_from_price, upgrade_payment_ids, founder_pricing,
            past_due_since, current_period_end
     FROM platform_subscriptions WHERE trainer_id = $1`,
    [trainerId],
  );
  return row;
}

// Reads the plan targeting of one banner, sorted so the order the migration writes does not matter.
async function readBannerPlanTiers(connectionString, bannerId) {
  const [row] = await runSql(connectionString, 'SELECT plan_tiers::text[] AS plan_tiers FROM app_banners WHERE id = $1', [bannerId]);
  return [...row.plan_tiers].sort();
}

// Reads every banner with its plan targeting in a stable order, for before/after comparisons.
function readAllBanners(connectionString) {
  return runSql(connectionString, 'SELECT id, title, plan_tiers::text[] AS plan_tiers, updated_at FROM app_banners ORDER BY id');
}

// Reads every subscription row in a stable order, for before/after comparisons.
function readAllSubscriptions(connectionString) {
  return runSql(
    connectionString,
    `SELECT trainer_id, tier::text AS tier, pending_tier::text AS pending_tier, upgraded_from_tier::text AS upgraded_from_tier,
            status::text AS status, price_amount::text AS price_amount
     FROM platform_subscriptions ORDER BY trainer_id`,
  );
}

e2eDescribe('e2e: migration — Platinum subscriptions become Pro', () => {
  const serverUrl = process.env.DATABASE_URL;
  const migrationName = listMigrations().find((name) => name.endsWith(MIGRATION_SUFFIX));
  let databaseName;
  let connectionString;
  let seq = 0;
  let trainers;
  let banners;
  let bannerAuthorId;
  let migrationSql;

  async function createTrainer(subscription) {
    seq += 1;
    const [user] = await runSql(
      connectionString,
      'INSERT INTO users (id, email, roles) VALUES (gen_random_uuid(), $1, $2) RETURNING id',
      [`merge-platinum-${seq}@example.com`, [TRAINER_ROLE]],
    );
    const [trainer] = await runSql(connectionString, 'INSERT INTO trainers (id, user_id) VALUES (gen_random_uuid(), $1) RETURNING id', [user.id]);
    await runSql(
      connectionString,
      `INSERT INTO platform_subscriptions
         (id, trainer_id, tier, status, asaas_subscription_id, billing_cycle, price_amount, founder_pricing, pending_tier,
          upgraded_from_tier, upgraded_from_price, upgrade_payment_ids, past_due_since, current_period_end, created_at, updated_at)
       VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), NOW())`,
      [
        trainer.id,
        subscription.tier,
        subscription.status ?? ACTIVE,
        subscription.asaasSubscriptionId ?? null,
        subscription.billingCycle ?? null,
        subscription.priceAmount ?? null,
        subscription.founderPricing ?? false,
        subscription.pendingTier ?? null,
        subscription.upgradedFromTier ?? null,
        subscription.upgradedFromPrice ?? null,
        subscription.upgradePaymentIds ?? [],
        subscription.pastDueSince ?? null,
        subscription.currentPeriodEnd ?? null,
      ],
    );
    return trainer.id;
  }

  async function createBanner(planTiers, { deleted = false } = {}) {
    seq += 1;
    const [banner] = await runSql(
      connectionString,
      `INSERT INTO app_banners (id, title, type, dismiss_policy, plan_tiers, created_by_id, updated_at, deleted_at)
       VALUES (gen_random_uuid(), $1, 'info', 'never', $2::"PlatformPlanTier"[], $3, NOW(), $4) RETURNING id`,
      [`Banner ${seq}`, planTiers, bannerAuthorId, deleted ? new Date() : null],
    );
    return banner.id;
  }

  beforeAll(async () => {
    expect(migrationName, `no migration directory ends with ${MIGRATION_SUFFIX}`).toBeDefined();
    migrationSql = readMigrationSql(migrationName);

    databaseName = `migration_check_${randomUUID().replace(/-/g, '')}`;
    await runSql(serverUrl, `CREATE DATABASE ${databaseName}`);
    connectionString = withDatabaseName(serverUrl, databaseName);
    for (const migration of listMigrations().filter((name) => name < migrationName)) {
      await runSql(connectionString, readMigrationSql(migration));
    }

    trainers = {
      paidPlatinum: await createTrainer({
        tier: PLATINUM,
        asaasSubscriptionId: 'sub_merge_paid_platinum',
        billingCycle: MONTHLY,
        priceAmount: FOUNDER_PLATINUM_PRICE,
        founderPricing: true,
        currentPeriodEnd: PERIOD_END,
      }),
      pastDuePlatinum: await createTrainer({
        tier: PLATINUM,
        status: PAST_DUE,
        asaasSubscriptionId: 'sub_merge_past_due_platinum',
        priceAmount: PLATINUM_PRICE,
        pastDueSince: PAST_DUE_SINCE,
      }),
      adminGrantedPlatinum: await createTrainer({ tier: PLATINUM }),
      platinumWithDowngradeToStarter: await createTrainer({
        tier: PLATINUM,
        asaasSubscriptionId: 'sub_merge_platinum_downgrade',
        priceAmount: PLATINUM_PRICE,
        pendingTier: STARTER,
      }),
      diamondWithDowngradeToPlatinum: await createTrainer({
        tier: DIAMOND,
        asaasSubscriptionId: 'sub_merge_diamond_downgrade',
        priceAmount: DIAMOND_PRICE,
        pendingTier: PLATINUM,
      }),
      diamondUpgradedFromPlatinum: await createTrainer({
        tier: DIAMOND,
        asaasSubscriptionId: 'sub_merge_diamond_upgraded',
        priceAmount: DIAMOND_PRICE,
        upgradedFromTier: PLATINUM,
        upgradedFromPrice: PLATINUM_PRICE,
        upgradePaymentIds: [UPGRADE_PAYMENT_ID],
      }),
      pro: await createTrainer({ tier: PRO, asaasSubscriptionId: 'sub_merge_pro', priceAmount: '49.90', pendingTier: DIAMOND }),
      starter: await createTrainer({ tier: STARTER, asaasSubscriptionId: 'sub_merge_starter', upgradedFromTier: FREE }),
      diamond: await createTrainer({ tier: DIAMOND, pendingTier: PRO, upgradedFromTier: STARTER }),
      free: await createTrainer({ tier: FREE }),
      beta: await createTrainer({ tier: BETA }),
    };

    const [author] = await runSql(
      connectionString,
      'INSERT INTO users (id, email, roles) VALUES (gen_random_uuid(), $1, $2) RETURNING id',
      ['merge-platinum-banner-author@example.com', [ADMIN_ROLE]],
    );
    bannerAuthorId = author.id;
    banners = {
      platinumOnly: await createBanner([PLATINUM]),
      platinumAmongOthers: await createBanner([STARTER, PLATINUM, DIAMOND]),
      platinumAndPro: await createBanner([PRO, PLATINUM]),
      platinumBeforePro: await createBanner([PLATINUM, PRO, BETA]),
      deletedPlatinum: await createBanner([PLATINUM], { deleted: true }),
      proOnly: await createBanner([PRO, DIAMOND]),
      everyPlan: await createBanner([]),
    };

    await runSql(connectionString, migrationSql);
  });

  afterAll(async () => {
    if (databaseName) {
      await runSql(serverUrl, `DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
    }
  });

  describe('rows on the PLATINUM tier', () => {
    it('moves a paid founder PLATINUM subscription to PRO and keeps its Asaas link, cycle, price and founder flag', async () => {
      const row = await readSubscription(connectionString, trainers.paidPlatinum);

      expect(row).toMatchObject({
        tier: PRO,
        status: ACTIVE,
        asaas_subscription_id: 'sub_merge_paid_platinum',
        price_amount: FOUNDER_PLATINUM_PRICE,
        founder_pricing: true,
        current_period_end: PERIOD_END,
      });
    });

    it('moves a past-due PLATINUM subscription to PRO and keeps its status and grace period start', async () => {
      const row = await readSubscription(connectionString, trainers.pastDuePlatinum);

      expect(row).toMatchObject({ tier: PRO, status: PAST_DUE, past_due_since: PAST_DUE_SINCE, asaas_subscription_id: 'sub_merge_past_due_platinum' });
    });

    it('moves an admin-granted PLATINUM subscription to PRO', async () => {
      const row = await readSubscription(connectionString, trainers.adminGrantedPlatinum);

      expect(row).toMatchObject({ tier: PRO, status: ACTIVE, asaas_subscription_id: null });
    });

    it('moves the tier of a PLATINUM row with a scheduled downgrade and keeps the pending tier', async () => {
      const row = await readSubscription(connectionString, trainers.platinumWithDowngradeToStarter);

      expect(row).toMatchObject({ tier: PRO, pending_tier: STARTER });
    });
  });

  describe('rows that name PLATINUM in another tier column', () => {
    it('moves a pending downgrade to PLATINUM to PRO and keeps the current tier', async () => {
      const row = await readSubscription(connectionString, trainers.diamondWithDowngradeToPlatinum);

      expect(row).toMatchObject({ tier: DIAMOND, pending_tier: PRO, price_amount: DIAMOND_PRICE });
    });

    it('moves the remembered pre-upgrade tier to PRO and keeps the remembered price and charges', async () => {
      const row = await readSubscription(connectionString, trainers.diamondUpgradedFromPlatinum);

      expect(row).toMatchObject({
        tier: DIAMOND,
        upgraded_from_tier: PRO,
        upgraded_from_price: PLATINUM_PRICE,
        upgrade_payment_ids: [UPGRADE_PAYMENT_ID],
      });
    });
  });

  describe('rows that never named PLATINUM', () => {
    it.each([
      ['pro', { tier: PRO, pending_tier: DIAMOND, upgraded_from_tier: null, price_amount: '49.90' }],
      ['starter', { tier: STARTER, pending_tier: null, upgraded_from_tier: FREE }],
      ['diamond', { tier: DIAMOND, pending_tier: PRO, upgraded_from_tier: STARTER }],
      ['free', { tier: FREE, pending_tier: null, upgraded_from_tier: null }],
      ['beta', { tier: BETA, pending_tier: null, upgraded_from_tier: null }],
    ])('leaves the %s row as it was', async (trainerKey, expected) => {
      const row = await readSubscription(connectionString, trainers[trainerKey]);

      expect(row).toMatchObject(expected);
    });
  });

  describe('app banners targeted at PLATINUM', () => {
    it('targets PRO instead of a banner aimed only at PLATINUM', async () => {
      expect(await readBannerPlanTiers(connectionString, banners.platinumOnly)).toEqual([PRO]);
    });

    it('swaps PLATINUM for PRO and keeps the other tiers of the banner', async () => {
      expect(await readBannerPlanTiers(connectionString, banners.platinumAmongOthers)).toEqual([DIAMOND, PRO, STARTER]);
    });

    it.each([
      ['PRO listed first', 'platinumAndPro', [PRO]],
      ['PLATINUM listed first', 'platinumBeforePro', [BETA, PRO]],
    ])('keeps a single PRO when the banner already targeted PRO (%s)', async (_label, bannerKey, expected) => {
      expect(await readBannerPlanTiers(connectionString, banners[bannerKey])).toEqual(expected);
    });

    it('swaps PLATINUM for PRO on a soft-deleted banner as well', async () => {
      expect(await readBannerPlanTiers(connectionString, banners.deletedPlatinum)).toEqual([PRO]);
    });

    it.each([
      ['a banner without PLATINUM', 'proOnly', [DIAMOND, PRO]],
      ['a banner shown to every plan', 'everyPlan', []],
    ])('leaves %s as it was', async (_label, bannerKey, expected) => {
      expect(await readBannerPlanTiers(connectionString, banners[bannerKey])).toEqual(expected);
    });

    it('leaves no banner targeting PLATINUM', async () => {
      const rows = await runSql(connectionString, `SELECT id FROM app_banners WHERE 'PLATINUM' = ANY(plan_tiers)`);

      expect(rows).toEqual([]);
    });
  });

  describe('whole table', () => {
    it('leaves no subscription naming PLATINUM in any tier column', async () => {
      const rows = await runSql(
        connectionString,
        `SELECT id FROM platform_subscriptions
         WHERE tier = 'PLATINUM' OR pending_tier = 'PLATINUM' OR upgraded_from_tier = 'PLATINUM'`,
      );

      expect(rows).toEqual([]);
    });

    it('keeps PLATINUM in the PlatformPlanTier enum', async () => {
      const rows = await runSql(connectionString, `SELECT unnest(enum_range(NULL::"PlatformPlanTier"))::text AS tier`);

      expect(rows.map((row) => row.tier)).toContain(PLATINUM);
    });

    it('is idempotent: running the SQL again does not fail and changes nothing', async () => {
      const before = { subscriptions: await readAllSubscriptions(connectionString), banners: await readAllBanners(connectionString) };

      await runSql(connectionString, migrationSql);

      expect({ subscriptions: await readAllSubscriptions(connectionString), banners: await readAllBanners(connectionString) }).toEqual(before);
    });
  });
});
