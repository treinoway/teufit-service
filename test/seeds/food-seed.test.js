import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { seedFoods } from '../../prisma/seeds/food-seed.js';
import { FoodSource } from '../../src/constants/nutrition.js';

// Counts Prisma clients built by the seed module, so importing it can be proven side-effect free.
const clientState = vi.hoisted(() => ({ constructed: 0 }));

vi.mock('@prisma/client', () => {
  const inertMethod = async () => ({ id: 'inert-row' });
  const inertModel = new Proxy({}, { get: (_target, key) => (key === 'then' ? undefined : inertMethod) });
  class InertPrismaClient {
    constructor() {
      clientState.constructed += 1;
      return new Proxy({}, {
        get: (_target, key) => {
          if (key === 'then') return undefined;
          return String(key).startsWith('$') ? inertMethod : inertModel;
        },
      });
    }
  }
  return { default: { PrismaClient: InertPrismaClient }, PrismaClient: InertPrismaClient };
});

const TACO = JSON.parse(readFileSync(new URL('../../prisma/seeds/data/taco.json', import.meta.url), 'utf8'));
const TBCA = JSON.parse(readFileSync(new URL('../../prisma/seeds/data/tbca.json', import.meta.url), 'utf8'));
const TACO_GROUP_COUNT = 15;
const TACO_FOOD_COUNT = 597;
const PARTIAL_FOOD_COUNT = 100;
const UNIQUE_VIOLATION_CODE = 'P2002';
const UNIQUE_KEYS = Object.freeze({ foodGroup: ['code'], food: ['tacoId', 'tbcaId'] });

// Tells whether a row satisfies a simple Prisma where (literal, `in`, `not`).
function matchesWhere(row, where = {}) {
  return Object.entries(where ?? {}).every(([key, condition]) => {
    const value = row[key] ?? null;
    if (condition !== null && typeof condition === 'object') {
      if ('in' in condition) return condition.in.includes(value);
      if ('not' in condition) return value !== (condition.not ?? null);
      if ('equals' in condition) return value === (condition.equals ?? null);
    }
    return value === (condition ?? null);
  });
}

// In-memory foodGroup/food tables with the unique keys of schema.prisma (FoodGroup.code, Food.tacoId, Food.tbcaId).
function createFoodWorld({ groups = [], foods = [] } = {}) {
  const tables = { foodGroup: [], food: [] };
  let sequence = 0;
  const clashes = (model, data) =>
    UNIQUE_KEYS[model].some((key) => data[key] != null && tables[model].some((row) => row[key] === data[key]));
  const insert = (model, data) => {
    if (clashes(model, data)) {
      throw Object.assign(new Error(`Unique constraint failed on ${model}`), { code: UNIQUE_VIOLATION_CODE });
    }
    sequence += 1;
    const row = { id: `${model}-${sequence}`, ...data };
    tables[model].push(row);
    return row;
  };
  const makeModel = (model) => ({
    count: vi.fn(async ({ where } = {}) => tables[model].filter((row) => matchesWhere(row, where)).length),
    findMany: vi.fn(async ({ where } = {}) => tables[model].filter((row) => matchesWhere(row, where)).map((row) => ({ ...row }))),
    createMany: vi.fn(async ({ data, skipDuplicates = false }) => {
      let count = 0;
      for (const item of Array.isArray(data) ? data : [data]) {
        try {
          insert(model, item);
          count += 1;
        } catch (error) {
          if (!skipDuplicates || error.code !== UNIQUE_VIOLATION_CODE) throw error;
        }
      }
      return { count };
    }),
  });
  const prisma = { foodGroup: makeModel('foodGroup'), food: makeModel('food') };
  prisma.$transaction = async (work) => (typeof work === 'function' ? work(prisma) : Promise.all(work));

  groups.forEach((group) => insert('foodGroup', group));
  foods.forEach((food) => {
    const { groupCode, ...rest } = food;
    const group = tables.foodGroup.find((row) => row.code === groupCode);
    insert('food', { ...rest, source: FoodSource.TACO, foodGroupId: group.id });
  });

  return { prisma, tables };
}

// World where the first `foodCount` TACO foods (and every TACO group) are already stored.
function createSeededTacoWorld(foodCount) {
  return createFoodWorld({ groups: TACO.groups, foods: TACO.foods.slice(0, foodCount) });
}

// Every createMany call recorded on a model of the world.
function createManyCalls(world, model) {
  return world.prisma[model].createMany.mock.calls.map(([args]) => args);
}

// Group code of a stored food row.
function groupCodeOf(world, foodRow) {
  return world.tables.foodGroup.find((group) => group.id === foodRow.foodGroupId)?.code;
}

describe('seedFoods (prisma/seeds/food-seed.js)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('should not create a database client when the module is imported', () => {
    expect(clientState.constructed).toBe(0);
  });

  it('should read a TACO dataset of 15 groups and 597 foods', () => {
    expect(TACO.groups).toHaveLength(TACO_GROUP_COUNT);
    expect(TACO.foods).toHaveLength(TACO_FOOD_COUNT);
  });

  describe('on an empty database', () => {
    it('should create the 15 TACO food groups', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const codes = world.tables.foodGroup.map((group) => group.code).sort();
      expect(codes).toEqual(TACO.groups.map((group) => group.code).sort());
    });

    it('should create the groups through createMany with skipDuplicates', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const calls = createManyCalls(world, 'foodGroup');
      expect(calls.length).toBeGreaterThan(0);
      calls.forEach((call) => expect(call.skipDuplicates).toBe(true));
    });

    it('should create every TACO food exactly once with source taco and its tacoId', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const foods = world.tables.food;
      expect(foods).toHaveLength(TACO_FOOD_COUNT);
      expect(foods.map((food) => food.tacoId).sort()).toEqual(TACO.foods.map((food) => food.tacoId).sort());
      foods.forEach((food) => expect(food.source).toBe(FoodSource.TACO));
    });

    it('should insert the foods through createMany with skipDuplicates', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const calls = createManyCalls(world, 'food');
      expect(calls.length).toBeGreaterThan(0);
      calls.forEach((call) => expect(call.skipDuplicates).toBe(true));
    });

    it('should link each food to the group of its groupCode', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const expectedGroupByTacoId = new Map(TACO.foods.map((food) => [food.tacoId, food.groupCode]));
      world.tables.food.forEach((food) => expect(groupCodeOf(world, food)).toBe(expectedGroupByTacoId.get(food.tacoId)));
    });

    it('should copy name and nutrient columns from the JSON without the groupCode key', async () => {
      const world = createFoodWorld();
      const { groupCode, ...expectedColumns } = TACO.foods[0];

      await seedFoods(world.prisma);

      const stored = world.tables.food.find((food) => food.tacoId === expectedColumns.tacoId);
      expect(stored).toMatchObject(expectedColumns);
      expect(stored).not.toHaveProperty('groupCode');
      expect(groupCodeOf(world, stored)).toBe(groupCode);
    });

    it('should store the foods as public ones (no nutritionist)', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      world.tables.food.forEach((food) => expect(food.nutritionistId ?? null).toBeNull());
    });

    it('should not seed any TBCA food by default', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma);

      const tbcaRows = world.tables.food.filter((food) => food.source === FoodSource.TBCA || food.tbcaId != null);
      expect(tbcaRows).toEqual([]);
    });

    it('should return a summary with the created groups and TACO foods', async () => {
      const world = createFoodWorld();

      const summary = await seedFoods(world.prisma);

      expect(summary).toMatchObject({ skipped: false, groups: TACO_GROUP_COUNT, foods: { taco: TACO_FOOD_COUNT } });
    });
  });

  describe('when TACO is already fully seeded', () => {
    it('should count the stored TACO foods', async () => {
      const world = createSeededTacoWorld(TACO_FOOD_COUNT);

      await seedFoods(world.prisma);

      expect(world.prisma.food.count).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ source: FoodSource.TACO }) }),
      );
    });

    it('should not call createMany at all', async () => {
      const world = createSeededTacoWorld(TACO_FOOD_COUNT);

      await seedFoods(world.prisma);

      expect(world.prisma.foodGroup.createMany).not.toHaveBeenCalled();
      expect(world.prisma.food.createMany).not.toHaveBeenCalled();
    });

    it('should report that the seed was skipped', async () => {
      const world = createSeededTacoWorld(TACO_FOOD_COUNT);

      const summary = await seedFoods(world.prisma);

      expect(summary).toMatchObject({ skipped: true });
    });
  });

  describe('when TACO is partially seeded', () => {
    it('should complete the TACO foods without duplicating any', async () => {
      const world = createSeededTacoWorld(PARTIAL_FOOD_COUNT);

      await seedFoods(world.prisma);

      const tacoIds = world.tables.food.map((food) => food.tacoId);
      expect(tacoIds).toHaveLength(TACO_FOOD_COUNT);
      expect(new Set(tacoIds).size).toBe(TACO_FOOD_COUNT);
    });

    it('should keep the rows that already existed untouched', async () => {
      const world = createSeededTacoWorld(PARTIAL_FOOD_COUNT);
      const existingIds = world.tables.food.map((food) => food.id);

      await seedFoods(world.prisma);

      expect(world.tables.food.slice(0, PARTIAL_FOOD_COUNT).map((food) => food.id)).toEqual(existingIds);
    });

    it('should not fail on the foods and groups already present', async () => {
      const world = createSeededTacoWorld(PARTIAL_FOOD_COUNT);

      await expect(seedFoods(world.prisma)).resolves.toMatchObject({ skipped: false });
    });

    it('should use skipDuplicates on every createMany call', async () => {
      const world = createSeededTacoWorld(PARTIAL_FOOD_COUNT);

      await seedFoods(world.prisma);

      const calls = [...createManyCalls(world, 'foodGroup'), ...createManyCalls(world, 'food')];
      expect(calls.length).toBeGreaterThan(0);
      calls.forEach((call) => expect(call.skipDuplicates).toBe(true));
    });

    it('should link the new foods to the groups that already existed', async () => {
      const world = createSeededTacoWorld(PARTIAL_FOOD_COUNT);

      await seedFoods(world.prisma);

      const expectedGroupByTacoId = new Map(TACO.foods.map((food) => [food.tacoId, food.groupCode]));
      expect(world.tables.foodGroup).toHaveLength(TACO_GROUP_COUNT);
      world.tables.food.forEach((food) => expect(groupCodeOf(world, food)).toBe(expectedGroupByTacoId.get(food.tacoId)));
    });
  });

  describe("with sources ['taco', 'tbca']", () => {
    const bothSources = { sources: [FoodSource.TACO, FoodSource.TBCA] };

    it('should also seed every TBCA food with source tbca and its tbcaId', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma, bothSources);

      const tbcaRows = world.tables.food.filter((food) => food.source === FoodSource.TBCA);
      expect(tbcaRows.map((food) => food.tbcaId).sort()).toEqual(TBCA.foods.map((food) => food.tbcaId).sort());
    });

    it('should still seed every TACO food', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma, bothSources);

      expect(world.tables.food.filter((food) => food.source === FoodSource.TACO)).toHaveLength(TACO_FOOD_COUNT);
    });

    it('should create the TBCA groups missing from TACO and link TBCA foods to their groupCode', async () => {
      const world = createFoodWorld();

      await seedFoods(world.prisma, bothSources);

      const expectedCodes = [...new Set([...TACO.groups, ...TBCA.groups].map((group) => group.code))].sort();
      expect(world.tables.foodGroup.map((group) => group.code).sort()).toEqual(expectedCodes);
      const expectedGroupByTbcaId = new Map(TBCA.foods.map((food) => [food.tbcaId, food.groupCode]));
      world.tables.food
        .filter((food) => food.source === FoodSource.TBCA)
        .forEach((food) => expect(groupCodeOf(world, food)).toBe(expectedGroupByTbcaId.get(food.tbcaId)));
    });

    it('should report the TBCA foods in the summary', async () => {
      const world = createFoodWorld();

      const summary = await seedFoods(world.prisma, bothSources);

      expect(summary).toMatchObject({ skipped: false, foods: { taco: TACO_FOOD_COUNT, tbca: TBCA.foods.length } });
    });
  });
});
