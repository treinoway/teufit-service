import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/nutritionist-patient-service.js', () => ({ requirePatientLink: vi.fn() }));
vi.mock('../../src/services/nutrition-sheet-service.js', () => ({ getSheet: vi.fn(), upsertSheet: vi.fn() }));
vi.mock('../../src/services/nutrition-training-activities-service.js', () => ({ suggestActivitiesFromTraining: vi.fn() }));

import { discardPlanChanges } from '../../src/services/nutrition-plan-service.js';
import { loadPlanView } from '../../src/services/nutrition-plan-access.js';
import { requirePatientLink } from '../../src/services/nutritionist-patient-service.js';
import { getSheet } from '../../src/services/nutrition-sheet-service.js';
import { buildPlanView, buildSnapshot } from '../../src/helpers/nutrition-plan-view.js';
import { createNutritionPlanWorld } from '../helpers/nutrition-plan-world.js';
import {
  BmrFormula,
  Objective,
  PlanStatus,
  Sex,
  SwapBasis,
  FoodSource,
  QuantityUnit,
  NutritionErrorCode,
  NutritionMessageCode,
} from '../../src/constants/nutrition.js';

const NUTRITIONIST_ID = 'nutri-1';
const PATIENT_ID = 'patient-1';
const PLAN_ID = 'plan-1';

const NOT_PUBLISHED_STATUS = 422;

const MEAL_COUNT = 7;
const OPTIONS_PER_MEAL = 3;
const ITEMS_PER_OPTION = 10;
const SUBSTITUTES_PER_ITEM = 3;
const OPTION_COUNT = MEAL_COUNT * OPTIONS_PER_MEAL;
const ITEM_COUNT = OPTION_COUNT * ITEMS_PER_OPTION;
const SUBSTITUTE_COUNT = ITEM_COUNT * SUBSTITUTES_PER_ITEM;
const TREE_LEVELS = 4;

const FOOD_CHICKEN = 'food-chicken';
const FOOD_RICE = 'food-rice';
const CUSTOM_GONE = 'food-custom-gone';
const FOOD_CYCLE = [FOOD_CHICKEN, FOOD_RICE, CUSTOM_GONE];

const PUBLISHED_VERSION = 5;
const PUBLISHED_AT = new Date('2026-12-20T10:00:00.000Z');
const FIRST_PUBLISHED_AT = new Date('2026-11-01T09:00:00.000Z');
const SUBSTITUTES_START = new Date('2026-12-01T10:00:00.000Z');
const EDITED_QUANTITY = 999;

const SHEET = Object.freeze({ sex: Sex.FEMALE, age: 29, weightKg: 66, heightCm: 165, bodyFatPct: 28 });
const NUTRITIONIST_USER = Object.freeze({ firstName: 'Ana', lastName: 'Nutri', avatarUrl: null });
const TREE_MODELS = ['dietMeal', 'dietMealOption', 'dietFoodItem', 'dietItemSubstitute'];
const NESTED_RELATIONS = ['options', 'items', 'substitutes'];

const GOALS = Object.freeze({
  bmrFormula: BmrFormula.MIFFLIN,
  activityFactor: 1.375,
  activities: [],
  objective: Objective.MAINTAIN,
  kcalTarget: 2000,
  proteinPerKg: 2,
  fatPerKg: 1,
  carbPerKg: null,
  carbIsRemainder: true,
  fiberMinG: 25,
});

const GUIDANCE = Object.freeze({
  waterTargetMl: 2000,
  freeMealsPerWeek: 1,
  freeMealText: 'Pizza no sábado',
  supplements: [],
  observations: 'Evitar frituras',
  patientMessage: 'Bom dia!',
});

// Id of the meal at a meal index.
function mealId(meal) {
  return `meal-${meal}`;
}

// Id of the option at a meal/option index.
function optionId(meal, option) {
  return `option-${meal}-${option}`;
}

// Id of the item at a meal/option/item index.
function itemId(meal, option, item) {
  return `item-${meal}-${option}-${item}`;
}

// Id of the substitute at a meal/option/item/substitute index.
function substituteId(meal, option, item, substitute) {
  return `sub-${meal}-${option}-${item}-${substitute}`;
}

// Integer range [0, count).
function range(count) {
  return Array.from({ length: count }, (_, index) => index);
}

// Item row of the big tree (food cycles through chicken, rice and a custom food).
function itemRow(meal, option, item) {
  return {
    id: itemId(meal, option, item),
    dietMealOptionId: optionId(meal, option),
    foodId: FOOD_CYCLE[item % FOOD_CYCLE.length],
    source: FoodSource.TACO,
    name: `Alimento ${meal}-${option}-${item}`,
    householdMeasure: null,
    quantity: 100 + item,
    unit: QuantityUnit.GRAM,
    swapBasis: item % 2 === 0 ? SwapBasis.PROTEIN : SwapBasis.KCAL,
    kcalPer100g: 150,
    proteinPer100g: 20,
    carbsPer100g: 10,
    fatPer100g: 5,
    fiberPer100g: 1,
    order: item,
  };
}

// Substitute row of the big tree (createdAt increasing in insertion order, so the published order is the insertion order).
function substituteRow(meal, option, item, substitute, createdAt) {
  return {
    id: substituteId(meal, option, item, substitute),
    dietFoodItemId: itemId(meal, option, item),
    foodId: FOOD_CYCLE[(item + substitute + 1) % FOOD_CYCLE.length],
    source: FoodSource.TACO,
    name: `Troca ${meal}-${option}-${item}-${substitute}`,
    householdMeasure: null,
    quantity: 50 + substitute,
    kcalPer100g: 150,
    proteinPer100g: 20,
    carbsPer100g: 10,
    fatPer100g: 5,
    fiberPer100g: 1,
    createdAt,
  };
}

// Rows of a published menu of the given size.
function treeRows({ meals = MEAL_COUNT, options = OPTIONS_PER_MEAL, items = ITEMS_PER_OPTION, substitutes = SUBSTITUTES_PER_ITEM } = {}) {
  const tree = { dietMeal: [], dietMealOption: [], dietFoodItem: [], dietItemSubstitute: [] };
  let tick = 0;
  for (const meal of range(meals)) {
    tree.dietMeal.push({ id: mealId(meal), dietProtocolId: PLAN_ID, name: `Refeição ${meal}`, time: '08:00', order: meal, tip: meal === 0 ? 'Dica' : null });
    for (const option of range(options)) {
      tree.dietMealOption.push({ id: optionId(meal, option), mealId: mealId(meal), position: option + 1 });
      for (const item of range(items)) {
        tree.dietFoodItem.push(itemRow(meal, option, item));
        for (const substitute of range(substitutes)) {
          tree.dietItemSubstitute.push(substituteRow(meal, option, item, substitute, new Date(SUBSTITUTES_START.getTime() + tick++ * 1000)));
        }
      }
    }
  }
  return tree;
}

// Nests flat tree rows into the plan row shape buildPlanView reads.
function nestTree(planRow, tree) {
  const substitutesOf = (id) => tree.dietItemSubstitute.filter((row) => row.dietFoodItemId === id);
  const itemsOf = (id) => tree.dietFoodItem.filter((row) => row.dietMealOptionId === id).map((row) => ({ ...row, substitutes: substitutesOf(row.id) }));
  const optionsOf = (id) => tree.dietMealOption.filter((row) => row.mealId === id).map((row) => ({ ...row, items: itemsOf(row.id) }));
  return { ...planRow, meals: tree.dietMeal.map((row) => ({ ...row, options: optionsOf(row.id) })) };
}

// Published plan row columns (without the tree and the snapshot).
function planColumns() {
  return {
    id: PLAN_ID,
    nutritionistId: NUTRITIONIST_ID,
    assigneeId: PATIENT_ID,
    status: PlanStatus.PUBLISHED,
    version: PUBLISHED_VERSION,
    publishedAt: PUBLISHED_AT,
    firstPublishedAt: FIRST_PUBLISHED_AT,
    hasUnpublishedChanges: false,
    ...GOALS,
    ...GUIDANCE,
  };
}

// Snapshot frozen at the last publish of the given tree.
function snapshotOf(tree) {
  return buildSnapshot(buildPlanView(nestTree(planColumns(), tree), SHEET), NUTRITIONIST_USER);
}

// Published world of the given size with pending draft edits (a meal removed, an item edited, a substitute added).
function pendingWorld(size) {
  const tree = treeRows(size);
  const foods = FOOD_CYCLE.map((id) => ({ id, name: id }));
  const world = createNutritionPlanWorld({ food: foods, dietProtocol: [{ ...planColumns(), publishedSnapshot: snapshotOf(tree) }], ...tree });
  world.remove('dietMeal', { id: mealId(0) });
  world.update('dietFoodItem', { id: tree.dietFoodItem.at(-1).id }, { quantity: EDITED_QUANTITY, order: 42 });
  world.insert('dietItemSubstitute', { ...substituteRow(0, 0, 0, 99, new Date()), dietFoodItemId: tree.dietFoodItem.at(-1).id, id: 'sub-added' });
  world.update('dietProtocol', { id: PLAN_ID }, { hasUnpublishedChanges: true });
  return world;
}

// Published world of the big snapshot whose custom food was deleted after publishing.
function bigWorld() {
  const world = pendingWorld();
  world.remove('food', { id: CUSTOM_GONE });
  return world;
}

// Runs the discard for the default nutritionist and plan.
function discard(world) {
  return discardPlanChanges(world.prisma, { nutritionistId: NUTRITIONIST_ID, planId: PLAN_ID });
}

// Writes to the meal tree recorded by the world.
function treeWrites(world) {
  return world.writes().filter((entry) => TREE_MODELS.includes(entry.model));
}

// Tree writes that insert rows (everything but the meal deleteMany).
function treeInserts(world) {
  return treeWrites(world).filter((entry) => entry.method !== 'deleteMany');
}

// Rows passed to the createMany calls of one tree model.
function createManyRows(world, model) {
  return treeInserts(world)
    .filter((entry) => entry.model === model && entry.method === 'createMany')
    .flatMap((entry) => [entry.args.data].flat());
}

// Snapshot meals with the given food ids replaced by null on items and substitutes.
function withFoodIdsNulled(meals, foodIds) {
  const clear = (row) => ({ ...row, foodId: foodIds.includes(row.foodId) ? null : row.foodId });
  return meals.map((meal) => ({
    ...meal,
    options: meal.options.map((option) => ({
      ...option,
      items: option.items.map((item) => ({ ...clear(item), substitutes: item.substitutes.map(clear) })),
    })),
  }));
}

// Flattens the snapshot meals into the rows of each tree level, in snapshot order, with the parent id.
function snapshotLevels(meals) {
  const options = meals.flatMap((meal) => meal.options.map((option) => ({ ...option, mealId: meal.id })));
  const items = options.flatMap((option) => option.items.map((item) => ({ ...item, optionId: option.id })));
  const substitutes = items.flatMap((item) => item.substitutes.map((substitute) => ({ ...substitute, itemId: item.id })));
  return { meals, options, items, substitutes };
}

// Published snapshot meals stored on the plan row.
function publishedMeals(world) {
  return world.row('dietProtocol', { id: PLAN_ID }).publishedSnapshot.meals;
}

describe('discardPlanChanges bulk restore (nutrition-plan-service.js)', () => {
  beforeEach(() => {
    requirePatientLink.mockResolvedValue(undefined);
    getSheet.mockResolvedValue({ ...SHEET });
  });

  describe('bounded number of tree writes', () => {
    it('should write a 7x3x10x3 tree with at most one insert call per level plus the meal deleteMany', async () => {
      const world = bigWorld();

      await discard(world);

      expect(treeInserts(world).length).toBeLessThanOrEqual(TREE_LEVELS);
      expect(treeWrites(world).length).toBeLessThanOrEqual(TREE_LEVELS + 1);
    });

    it('should not issue any per-row create on the tree models', async () => {
      const world = bigWorld();

      await discard(world);

      expect(treeWrites(world).filter((entry) => entry.method === 'create').map((entry) => entry.model)).toEqual([]);
    });

    it('should issue exactly one createMany per tree level', async () => {
      const world = bigWorld();

      await discard(world);

      const calls = treeInserts(world).map((entry) => [entry.model, entry.method]);
      expect(calls).toEqual(TREE_MODELS.map((model) => [model, 'createMany']));
    });

    it('should use the same number of tree writes for a one-row-per-level plan as for the big plan', async () => {
      const small = pendingWorld({ meals: 2, options: 1, items: 1, substitutes: 1 });
      const big = bigWorld();

      await discard(small);
      await discard(big);

      expect(treeWrites(big).length).toBe(treeWrites(small).length);
    });

    it('should pass flat rows to createMany (no nested relation writes)', async () => {
      const world = bigWorld();

      await discard(world);

      const rows = TREE_MODELS.flatMap((model) => createManyRows(world, model));
      expect(rows).toHaveLength(MEAL_COUNT + OPTION_COUNT + ITEM_COUNT + SUBSTITUTE_COUNT);
      expect(rows.filter((row) => NESTED_RELATIONS.some((key) => key in row))).toEqual([]);
    });
  });

  describe('createMany payload per level', () => {
    it('should insert every snapshot meal with its id, plan FK, name, time, order and tip', async () => {
      const world = bigWorld();
      const { meals } = snapshotLevels(publishedMeals(world));

      await discard(world);

      const rows = createManyRows(world, 'dietMeal');
      expect(rows).toHaveLength(MEAL_COUNT);
      expect(rows).toEqual(
        meals.map((meal) => expect.objectContaining({ id: meal.id, dietProtocolId: PLAN_ID, name: meal.name, time: meal.time, order: meal.order, tip: meal.tip })),
      );
    });

    it('should insert every snapshot option with its id, meal FK and position', async () => {
      const world = bigWorld();
      const { options } = snapshotLevels(publishedMeals(world));

      await discard(world);

      const rows = createManyRows(world, 'dietMealOption');
      expect(rows).toHaveLength(OPTION_COUNT);
      expect(rows).toEqual(options.map((option) => expect.objectContaining({ id: option.id, mealId: option.mealId, position: option.position })));
    });

    it('should insert every snapshot item with its id, option FK, order, swap basis and a nulled foodId for the deleted food', async () => {
      const world = bigWorld();
      const { items } = snapshotLevels(withFoodIdsNulled(publishedMeals(world), [CUSTOM_GONE]));

      await discard(world);

      const rows = createManyRows(world, 'dietFoodItem');
      expect(rows).toHaveLength(ITEM_COUNT);
      expect(rows).toEqual(
        items.map((item) =>
          expect.objectContaining({ id: item.id, dietMealOptionId: item.optionId, order: item.order, swapBasis: item.swapBasis, foodId: item.foodId }),
        ),
      );
    });

    it('should insert every snapshot substitute with its id, item FK and a nulled foodId for the deleted food', async () => {
      const world = bigWorld();
      const { substitutes } = snapshotLevels(withFoodIdsNulled(publishedMeals(world), [CUSTOM_GONE]));

      await discard(world);

      const rows = createManyRows(world, 'dietItemSubstitute');
      expect(rows).toHaveLength(SUBSTITUTE_COUNT);
      expect(rows).toEqual(substitutes.map((substitute) => expect.objectContaining({ id: substitute.id, dietFoodItemId: substitute.itemId, foodId: substitute.foodId })));
    });

    it('should give the substitutes of each item strictly increasing explicit createdAt values in snapshot order', async () => {
      const world = bigWorld();
      const { items } = snapshotLevels(publishedMeals(world));

      await discard(world);

      const createdAtById = new Map(createManyRows(world, 'dietItemSubstitute').map((row) => [row.id, row.createdAt]));
      const unordered = items.filter((item) => {
        const instants = item.substitutes.map((substitute) => new Date(createdAtById.get(substitute.id)).getTime());
        return instants.some((instant, index) => Number.isNaN(instant) || (index > 0 && instant <= instants[index - 1]));
      });
      expect(unordered.map((item) => item.id)).toEqual([]);
    });
  });

  describe('restored Plan', () => {
    it('should return the meals tree equal to the published snapshot (deleted food nulled)', async () => {
      const world = bigWorld();
      const expected = withFoodIdsNulled(publishedMeals(world), [CUSTOM_GONE]);

      const plan = await discard(world);

      expect(plan.meals).toEqual(expected);
    });

    it('should persist the restored tree so a later load returns the snapshot meals', async () => {
      const world = bigWorld();
      const expected = withFoodIdsNulled(publishedMeals(world), [CUSTOM_GONE]);

      await discard(world);
      const reloaded = await loadPlanView(world.prisma, { nutritionistId: NUTRITIONIST_ID, planId: PLAN_ID });

      expect(reloaded.meals).toEqual(expected);
    });

    it('should restore the edited item quantity and drop the substitute added after publishing', async () => {
      const world = bigWorld();
      const lastItem = itemId(MEAL_COUNT - 1, OPTIONS_PER_MEAL - 1, ITEMS_PER_OPTION - 1);

      await discard(world);

      expect(Number(world.row('dietFoodItem', { id: lastItem }).quantity)).not.toBe(EDITED_QUANTITY);
      expect(world.row('dietItemSubstitute', { id: 'sub-added' })).toBeNull();
    });
  });

  describe('published plan without a snapshot', () => {
    const snapshotlessWorld = ({ hasUnpublishedChanges }) => {
      const tree = treeRows({ meals: 1, options: 1, items: 1, substitutes: 1 });
      const planRow = { ...planColumns(), publishedSnapshot: null, hasUnpublishedChanges };
      return createNutritionPlanWorld({ food: FOOD_CYCLE.map((id) => ({ id, name: id })), dietProtocol: [planRow], ...tree });
    };

    it('should reject with 422 NUTRITION_PLAN_NOT_PUBLISHED when the plan has pending changes', async () => {
      const world = snapshotlessWorld({ hasUnpublishedChanges: true });

      await expect(discard(world)).rejects.toMatchObject({
        httpStatus: NOT_PUBLISHED_STATUS,
        error: NutritionErrorCode.PLAN_NOT_PUBLISHED,
        messageCode: NutritionMessageCode.PLAN_NOT_PUBLISHED,
      });
    });

    it('should reject with 422 NUTRITION_PLAN_NOT_PUBLISHED when the plan has no pending changes', async () => {
      const world = snapshotlessWorld({ hasUnpublishedChanges: false });

      await expect(discard(world)).rejects.toMatchObject({
        httpStatus: NOT_PUBLISHED_STATUS,
        error: NutritionErrorCode.PLAN_NOT_PUBLISHED,
        messageCode: NutritionMessageCode.PLAN_NOT_PUBLISHED,
      });
    });

    it('should not write anything', async () => {
      const world = snapshotlessWorld({ hasUnpublishedChanges: true });

      await discard(world).catch(() => null);

      expect(world.writes()).toEqual([]);
    });
  });
});
