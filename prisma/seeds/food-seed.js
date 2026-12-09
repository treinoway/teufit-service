/**
 * Food seed: public food groups and foods from the versioned TACO (and, on request, TBCA) datasets.
 *
 * Usage:
 *   node prisma/seeds/food-seed.js                     # TACO only (prod/staging preDeploy)
 *   node prisma/seeds/food-seed.js --sources=taco,tbca # also TBCA (dev only: not licensed for commercial use)
 *
 * Idempotent: exits early when every requested source is fully stored; otherwise inserts only the
 * missing rows (createMany with skipDuplicates on FoodGroup.code / Food.tacoId / Food.tbcaId).
 */

import 'dotenv/config';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import prismaClient from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { FoodSource } from '../../src/constants/nutrition.js';

const DATASET_URLS = Object.freeze({
  [FoodSource.TACO]: new URL('./data/taco.json', import.meta.url),
  [FoodSource.TBCA]: new URL('./data/tbca.json', import.meta.url),
});
const DEFAULT_SOURCES = Object.freeze([FoodSource.TACO]);
const CREATE_MANY_CHUNK_SIZE = 500;
const SOURCES_FLAG_PREFIX = '--sources=';

// Reads the JSON dataset ({ groups, foods }) of a food source.
function loadDataset(source) {
  const datasetUrl = DATASET_URLS[source];
  if (!datasetUrl) throw new Error(`Unknown food source "${source}"`);
  return JSON.parse(readFileSync(datasetUrl, 'utf8'));
}

// Splits a list into chunks of at most `size` items.
function chunk(items, size) {
  const chunks = [];
  for (let start = 0; start < items.length; start += size) chunks.push(items.slice(start, start + size));
  return chunks;
}

// Inserts rows in chunks with createMany, skipping the ones that clash with a unique key.
async function createManyInChunks(model, rows) {
  let created = 0;
  for (const rowsChunk of chunk(rows, CREATE_MANY_CHUNK_SIZE)) {
    const { count } = await model.createMany({ data: rowsChunk, skipDuplicates: true });
    created += count;
  }
  return created;
}

// Tells whether every food of each dataset is already stored under its source.
async function isFullySeeded(prisma, datasets) {
  for (const [source, dataset] of datasets) {
    const stored = await prisma.food.count({ where: { source } });
    if (stored !== dataset.foods.length) return false;
  }
  return true;
}

// Unique groups (by code) across the datasets, first occurrence wins.
function collectGroups(datasets) {
  const groupsByCode = new Map();
  for (const [, dataset] of datasets) {
    dataset.groups.forEach(({ name, code }) => {
      if (!groupsByCode.has(code)) groupsByCode.set(code, { name, code });
    });
  }
  return [...groupsByCode.values()];
}

// Creates the missing groups and returns a map of group code to group id.
async function seedGroups(prisma, groups) {
  await createManyInChunks(prisma.foodGroup, groups);
  const storedGroups = await prisma.foodGroup.findMany({
    where: { code: { in: groups.map((group) => group.code) } },
  });
  return new Map(storedGroups.map((group) => [group.code, group.id]));
}

// Builds Food rows of a dataset, linked to their group id and tagged with the source.
function toFoodRows(source, dataset, groupIdByCode) {
  return dataset.foods.flatMap(({ groupCode, ...columns }) => {
    const foodGroupId = groupIdByCode.get(groupCode);
    if (!foodGroupId) {
      console.warn(`Unknown group code "${groupCode}" for food "${columns.name}". Skipping.`);
      return [];
    }
    return [{ ...columns, source, foodGroupId }];
  });
}

/**
 * Seeds the public food groups and foods of the requested sources.
 * @param {object} prisma - Prisma client (or transaction client).
 * @param {{ sources?: string[] }} [options] - Sources to seed; TACO only by default.
 * @returns {Promise<{ skipped: boolean, groups?: number, foods?: Record<string, number> }>}
 */
export async function seedFoods(prisma, { sources = DEFAULT_SOURCES } = {}) {
  const datasets = sources.map((source) => [source, loadDataset(source)]);

  if (await isFullySeeded(prisma, datasets)) {
    console.log(`Food seed skipped: ${sources.join(', ')} already seeded.`);
    return { skipped: true };
  }

  const groups = collectGroups(datasets);
  const groupIdByCode = await seedGroups(prisma, groups);

  const foods = {};
  for (const [source, dataset] of datasets) {
    await createManyInChunks(prisma.food, toFoodRows(source, dataset, groupIdByCode));
    foods[source] = await prisma.food.count({ where: { source } });
  }

  console.log(`Food seed complete: ${groupIdByCode.size} groups, foods ${JSON.stringify(foods)}.`);
  return { skipped: false, groups: groupIdByCode.size, foods };
}

// Reads `--sources=taco,tbca` from the command line arguments (TACO only when absent or empty).
function parseSourcesFlag(argv) {
  const flag = argv.find((argument) => argument.startsWith(SOURCES_FLAG_PREFIX));
  if (!flag) return DEFAULT_SOURCES;
  const sources = flag.slice(SOURCES_FLAG_PREFIX.length).split(',').map((source) => source.trim()).filter(Boolean);
  return sources.length > 0 ? sources : DEFAULT_SOURCES;
}

// Runs the seed against DATABASE_URL and closes the connection and its pool.
async function runFromCommandLine() {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
  const { PrismaClient } = prismaClient;
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    await seedFoods(prisma, { sources: parseSourcesFlag(process.argv.slice(2)) });
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

// Tells whether this module is the entry script (paths with spaces, accents or symlinks included).
function isEntryScript(moduleUrl, entryPath) {
  if (!entryPath) return false;
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(path.resolve(entryPath));
  } catch {
    return false;
  }
}

if (isEntryScript(import.meta.url, process.argv[1])) {
  runFromCommandLine().catch((error) => {
    console.error('Food seed failed:', error);
    process.exit(1);
  });
}
