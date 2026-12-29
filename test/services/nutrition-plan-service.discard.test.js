import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/nutritionist-patient-service.js', () => ({ requirePatientLink: vi.fn() }));
vi.mock('../../src/services/nutrition-sheet-service.js', () => ({ getSheet: vi.fn(), upsertSheet: vi.fn() }));
vi.mock('../../src/services/nutrition-training-activities-service.js', () => ({ suggestActivitiesFromTraining: vi.fn() }));

import { discardPlanChanges } from '../../src/services/nutrition-plan-service.js';
import { loadPlanView } from '../../src/services/nutrition-plan-access.js';
import { requirePatientLink } from '../../src/services/nutritionist-patient-service.js';
import { getSheet } from '../../src/services/nutrition-sheet-service.js';
import { buildPlanView, buildSnapshot } from '../../src/helpers/nutrition-plan-view.js';
import { NotFoundAppError } from '../../src/errors/app-error.js';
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
const OTHER_NUTRITIONIST_ID = 'nutri-2';
const PATIENT_ID = 'patient-1';
const PLAN_ID = 'plan-1';
const MISSING_PLAN_ID = 'plan-missing';

const NOT_PUBLISHED_STATUS = 422;
const NOT_PUBLISHED_ERROR = 'NUTRITION_PLAN_NOT_PUBLISHED';
const NOT_PUBLISHED_MESSAGE_CODE = 'nutrition.plan.notPublished';
const NOT_FOUND_STATUS = 404;

const FOOD_CHICKEN = 'food-chicken';
const FOOD_PATINHO = 'food-patinho';
const FOOD_RICE = 'food-rice';
const CUSTOM_BREAD = 'food-custom-bread';
const CUSTOM_EGG = 'food-custom-egg';

const MEAL_BREAKFAST = 'meal-breakfast';
const MEAL_LUNCH = 'meal-lunch';
const MEAL_SNACK = 'meal-snack';
const OPTION_BREAKFAST_1 = 'option-breakfast-1';
const OPTION_BREAKFAST_2 = 'option-breakfast-2';
const OPTION_LUNCH_1 = 'option-lunch-1';
const OPTION_SNACK_1 = 'option-snack-1';
const ITEM_CHICKEN = 'item-chicken';
const ITEM_BREAD = 'item-bread';
const ITEM_CHICKEN_COPY = 'item-chicken-copy';
const ITEM_RICE = 'item-rice';
const ITEM_SNACK = 'item-snack';
const SUB_PATINHO = 'sub-patinho';
const SUB_EGG = 'sub-egg';
const SUB_ADDED = 'sub-added';

const PUBLISHED_VERSION = 3;
const PUBLISHED_AT = new Date('2026-12-20T10:00:00.000Z');
const FIRST_PUBLISHED_AT = new Date('2026-11-01T09:00:00.000Z');
const SUB_PATINHO_CREATED_AT = new Date('2026-12-01T10:00:00.000Z');
const SUB_EGG_CREATED_AT = new Date('2026-12-01T10:05:00.000Z');
const SUB_ADDED_CREATED_AT = new Date('2026-12-25T10:00:00.000Z');

const SHEET = Object.freeze({ sex: Sex.FEMALE, age: 29, weightKg: 66, heightCm: 165, bodyFatPct: 28 });
const NUTRITIONIST_USER = Object.freeze({ firstName: 'Ana', lastName: 'Nutri', avatarUrl: null });
const TREE_MODELS = ['dietMeal', 'dietMealOption', 'dietFoodItem', 'dietItemSubstitute'];

const PUBLISHED_GOALS = Object.freeze({
  bmrFormula: BmrFormula.MIFFLIN,
  activityFactor: 1.375,
  activities: [{ name: 'Musculação', met: 5, minutes: 60, perWeek: 4, included: true, fromTraining: true }],
  objective: Objective.MAINTAIN,
  kcalTarget: 2000,
  proteinPerKg: 2,
  fatPerKg: 1,
  carbPerKg: null,
  carbIsRemainder: true,
  fiberMinG: 25,
});

const DRAFT_GOALS = Object.freeze({
  bmrFormula: BmrFormula.KATCH_MCARDLE,
  activityFactor: 1.55,
  activities: [],
  objective: Objective.DEFICIT_10,
  kcalTarget: 2500,
  proteinPerKg: 1.6,
  fatPerKg: 0.8,
  carbPerKg: 4,
  carbIsRemainder: false,
  fiberMinG: 30,
});

const PUBLISHED_GUIDANCE = Object.freeze({
  waterTargetMl: 2000,
  freeMealsPerWeek: 1,
  freeMealText: 'Pizza no sábado',
  supplements: [{ name: 'Creatina', dose: '3 g', when: '08:00' }],
  observations: 'Evitar frituras',
  patientMessage: 'Bom dia!',
});

const DRAFT_GUIDANCE = Object.freeze({
  waterTargetMl: 3500,
  freeMealsPerWeek: 2,
  freeMealText: 'Hambúrguer',
  supplements: [],
  observations: null,
  patientMessage: 'Mudou tudo',
});

// Item row of the plan tree with per-100g columns.
function itemRow(id, optionId, fields) {
  return {
    id,
    dietMealOptionId: optionId,
    householdMeasure: null,
    unit: QuantityUnit.GRAM,
    swapBasis: SwapBasis.PROTEIN,
    ...fields,
  };
}

// Rows of the published menu: breakfast (2 options; chicken with 2 ordered substitutes, custom bread) and lunch (rice).
function publishedTreeRows() {
  return {
    dietMeal: [
      { id: MEAL_BREAKFAST, dietProtocolId: PLAN_ID, name: 'Café', time: '07:00', order: 0, tip: 'Beba água antes' },
      { id: MEAL_LUNCH, dietProtocolId: PLAN_ID, name: 'Almoço', time: '12:00', order: 1, tip: null },
    ],
    dietMealOption: [
      { id: OPTION_BREAKFAST_1, mealId: MEAL_BREAKFAST, position: 1 },
      { id: OPTION_BREAKFAST_2, mealId: MEAL_BREAKFAST, position: 2 },
      { id: OPTION_LUNCH_1, mealId: MEAL_LUNCH, position: 1 },
    ],
    dietFoodItem: [
      itemRow(ITEM_CHICKEN, OPTION_BREAKFAST_1, {
        foodId: FOOD_CHICKEN, source: FoodSource.TACO, name: 'Frango, filé, grelhado', householdMeasure: '1 filé médio', quantity: 120,
        kcalPer100g: 159, proteinPer100g: 32, carbsPer100g: 0, fatPer100g: 2.5, fiberPer100g: 0, order: 0,
      }),
      itemRow(ITEM_BREAD, OPTION_BREAKFAST_1, {
        foodId: CUSTOM_BREAD, source: FoodSource.CUSTOM, name: 'Pão caseiro', quantity: 50,
        kcalPer100g: 280, proteinPer100g: 9, carbsPer100g: 50, fatPer100g: 4, fiberPer100g: 2.5, swapBasis: SwapBasis.KCAL, order: 1,
      }),
      itemRow(ITEM_CHICKEN_COPY, OPTION_BREAKFAST_2, {
        foodId: FOOD_CHICKEN, source: FoodSource.TACO, name: 'Frango, filé, grelhado', quantity: 120,
        kcalPer100g: 159, proteinPer100g: 32, carbsPer100g: 0, fatPer100g: 2.5, fiberPer100g: 0, order: 0,
      }),
      itemRow(ITEM_RICE, OPTION_LUNCH_1, {
        foodId: FOOD_RICE, source: FoodSource.TACO, name: 'Arroz, integral, cozido', householdMeasure: '4 colheres de sopa', quantity: 100,
        kcalPer100g: 124, proteinPer100g: 2.6, carbsPer100g: 25.8, fatPer100g: 1, fiberPer100g: 2.7, order: 0,
      }),
    ],
    dietItemSubstitute: [
      {
        id: SUB_PATINHO, dietFoodItemId: ITEM_CHICKEN, foodId: FOOD_PATINHO, source: FoodSource.TACO, name: 'Patinho, grelhado',
        householdMeasure: '1 bife', quantity: 106.95, kcalPer100g: 219, proteinPer100g: 35.9, carbsPer100g: 0, fatPer100g: 7.3,
        fiberPer100g: 0, createdAt: SUB_PATINHO_CREATED_AT,
      },
      {
        id: SUB_EGG, dietFoodItemId: ITEM_CHICKEN, foodId: CUSTOM_EGG, source: FoodSource.CUSTOM, name: 'Ovo caipira',
        householdMeasure: null, quantity: 295.38, kcalPer100g: 143, proteinPer100g: 13, carbsPer100g: 0.7, fatPer100g: 9.5,
        fiberPer100g: 0, createdAt: SUB_EGG_CREATED_AT,
      },
    ],
  };
}

// Nests flat tree rows into the plan row shape buildPlanView reads (substitutes in insertion order).
function nestTree(planRow, tree) {
  const substitutesOf = (itemId) => tree.dietItemSubstitute.filter((row) => row.dietFoodItemId === itemId);
  const itemsOf = (optionId) => tree.dietFoodItem.filter((row) => row.dietMealOptionId === optionId).map((row) => ({ ...row, substitutes: substitutesOf(row.id) }));
  const optionsOf = (mealId) => tree.dietMealOption.filter((row) => row.mealId === mealId).map((row) => ({ ...row, items: itemsOf(row.id) }));
  return { ...planRow, meals: tree.dietMeal.map((row) => ({ ...row, options: optionsOf(row.id) })) };
}

// Plan row (without the tree) with the given goals and guidance columns.
function planColumns(goals, guidance) {
  return {
    id: PLAN_ID,
    nutritionistId: NUTRITIONIST_ID,
    assigneeId: PATIENT_ID,
    status: PlanStatus.PUBLISHED,
    version: PUBLISHED_VERSION,
    publishedAt: PUBLISHED_AT,
    firstPublishedAt: FIRST_PUBLISHED_AT,
    hasUnpublishedChanges: false,
    ...goals,
    ...guidance,
  };
}

// Snapshot frozen at the last publish (goals included, as publishes after this delivery store them).
function publishedSnapshot(tree) {
  const view = buildPlanView(nestTree(planColumns(PUBLISHED_GOALS, PUBLISHED_GUIDANCE), tree), SHEET);
  return { ...buildSnapshot(view, NUTRITIONIST_USER), goals: view.goals };
}

// Food rows referenced by the tree (custom foods included unless deleted).
function foodRows({ withCustomFoods = true } = {}) {
  const ids = [FOOD_CHICKEN, FOOD_PATINHO, FOOD_RICE, ...(withCustomFoods ? [CUSTOM_BREAD, CUSTOM_EGG] : [])];
  return ids.map((id) => ({ id, name: id }));
}

// World holding the published plan exactly as published (no pending changes yet).
function publishedWorld({ snapshot } = {}) {
  const tree = publishedTreeRows();
  const planRow = { ...planColumns(PUBLISHED_GOALS, PUBLISHED_GUIDANCE), publishedSnapshot: snapshot ?? publishedSnapshot(tree) };
  return createNutritionPlanWorld({ food: foodRows(), dietProtocol: [planRow], ...tree });
}

// Draft edits after publishing: menu (quantities, basis, order, substitutes, meals, options), goals and guidance.
function applyPendingEdits(world) {
  world.update('dietFoodItem', { id: ITEM_CHICKEN }, { quantity: 300, swapBasis: SwapBasis.KCAL, order: 1 });
  world.update('dietFoodItem', { id: ITEM_BREAD }, { quantity: 80, order: 0, householdMeasure: '2 fatias' });
  world.remove('dietItemSubstitute', { id: SUB_PATINHO });
  world.insert('dietItemSubstitute', {
    id: SUB_ADDED, dietFoodItemId: ITEM_CHICKEN, foodId: FOOD_RICE, source: FoodSource.TACO, name: 'Arroz, integral, cozido',
    householdMeasure: null, quantity: 999, kcalPer100g: 124, proteinPer100g: 2.6, carbsPer100g: 25.8, fatPer100g: 1, fiberPer100g: 2.7,
    createdAt: SUB_ADDED_CREATED_AT,
  });
  world.update('dietItemSubstitute', { id: SUB_EGG }, { quantity: 10 });
  world.remove('dietMealOption', { id: OPTION_BREAKFAST_2 });
  world.remove('dietMeal', { id: MEAL_LUNCH });
  world.update('dietMeal', { id: MEAL_BREAKFAST }, { name: 'Café da manhã', time: '08:30', order: 4, tip: null });
  world.insert('dietMeal', { id: MEAL_SNACK, dietProtocolId: PLAN_ID, name: 'Lanche', time: '16:00', order: 0, tip: null });
  world.insert('dietMealOption', { id: OPTION_SNACK_1, mealId: MEAL_SNACK, position: 1 });
  world.insert('dietFoodItem', itemRow(ITEM_SNACK, OPTION_SNACK_1, {
    foodId: FOOD_RICE, source: FoodSource.TACO, name: 'Arroz, integral, cozido', quantity: 50,
    kcalPer100g: 124, proteinPer100g: 2.6, carbsPer100g: 25.8, fatPer100g: 1, fiberPer100g: 2.7, order: 0,
  }));
  world.update('dietProtocol', { id: PLAN_ID }, { ...DRAFT_GOALS, ...DRAFT_GUIDANCE, hasUnpublishedChanges: true });
}

// Published world with pending draft edits.
function pendingWorld(options) {
  const world = publishedWorld(options);
  applyPendingEdits(world);
  return world;
}

// Snapshot as stored before this delivery (no goals key).
function withoutGoals(snapshot) {
  return Object.fromEntries(Object.entries(snapshot).filter(([key]) => key !== 'goals'));
}

// Runs the discard for the default nutritionist and plan.
function discard(world, { nutritionistId = NUTRITIONIST_ID, planId = PLAN_ID } = {}) {
  return discardPlanChanges(world.prisma, { nutritionistId, planId });
}

// Ids of the rows of a tree model, sorted.
function idsOf(world, model) {
  return world.rows(model).map((row) => row.id).sort();
}

// Writes to the meal tree recorded by the world.
function treeWrites(world) {
  return world.writes().filter((entry) => TREE_MODELS.includes(entry.model));
}

// Tells whether a log entry is the plan row lock (FOR [NO KEY] UPDATE on diet_protocols for the plan).
function isPlanLock(entry) {
  return Boolean(entry.raw) && /diet_protocols/i.test(entry.sql) && /for (no key )?update/i.test(entry.sql) && entry.values.includes(PLAN_ID);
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

describe('discardPlanChanges (nutrition-plan-service.js)', () => {
  beforeEach(() => {
    requirePatientLink.mockResolvedValue(undefined);
    getSheet.mockResolvedValue({ ...SHEET });
  });

  describe('menu restore', () => {
    it('should return the Plan with the meals tree equal to the published snapshot', async () => {
      const world = pendingWorld();
      const { meals } = world.row('dietProtocol', { id: PLAN_ID }).publishedSnapshot;

      const plan = await discard(world);

      expect(plan.meals).toEqual(meals);
    });

    it('should persist the restored tree so a later load returns the snapshot meals', async () => {
      const world = pendingWorld();
      const { meals } = world.row('dietProtocol', { id: PLAN_ID }).publishedSnapshot;

      await discard(world);
      const reloaded = await loadPlanView(world.prisma, { nutritionistId: NUTRITIONIST_ID, planId: PLAN_ID });

      expect(reloaded.meals).toEqual(meals);
    });

    it('should recreate meals, options, items and substitutes with the snapshot ids', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(idsOf(world, 'dietMeal')).toEqual([MEAL_BREAKFAST, MEAL_LUNCH].sort());
      expect(idsOf(world, 'dietMealOption')).toEqual([OPTION_BREAKFAST_1, OPTION_BREAKFAST_2, OPTION_LUNCH_1].sort());
      expect(idsOf(world, 'dietFoodItem')).toEqual([ITEM_CHICKEN, ITEM_BREAD, ITEM_CHICKEN_COPY, ITEM_RICE].sort());
      expect(idsOf(world, 'dietItemSubstitute')).toEqual([SUB_PATINHO, SUB_EGG].sort());
    });

    it('should drop the meal, option, item and substitute added after publishing', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(world.row('dietMeal', { id: MEAL_SNACK })).toBeNull();
      expect(world.row('dietMealOption', { id: OPTION_SNACK_1 })).toBeNull();
      expect(world.row('dietFoodItem', { id: ITEM_SNACK })).toBeNull();
      expect(world.row('dietItemSubstitute', { id: SUB_ADDED })).toBeNull();
    });

    it('should restore the meal order, names and times of the snapshot', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan.meals.map(({ id, name, time, order, tip }) => ({ id, name, time, order, tip }))).toEqual([
        { id: MEAL_BREAKFAST, name: 'Café', time: '07:00', order: 0, tip: 'Beba água antes' },
        { id: MEAL_LUNCH, name: 'Almoço', time: '12:00', order: 1, tip: null },
      ]);
    });

    it('should restore the item order of an option by the snapshot order values', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan.meals[0].options[0].items.map((item) => [item.id, item.order])).toEqual([
        [ITEM_CHICKEN, 0],
        [ITEM_BREAD, 1],
      ]);
    });

    it('should restore quantities, swap basis and household measures of the items', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(world.row('dietFoodItem', { id: ITEM_CHICKEN })).toMatchObject({ swapBasis: SwapBasis.PROTEIN, order: 0 });
      expect(Number(world.row('dietFoodItem', { id: ITEM_CHICKEN }).quantity)).toBe(120);
      expect(world.row('dietFoodItem', { id: ITEM_BREAD }).householdMeasure).toBeNull();
      expect(Number(world.row('dietFoodItem', { id: ITEM_BREAD }).quantity)).toBe(50);
    });

    it('should restore the per-100g columns of items and substitutes from the snapshot', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(world.row('dietItemSubstitute', { id: SUB_PATINHO })).toMatchObject({ foodId: FOOD_PATINHO, source: FoodSource.TACO, name: 'Patinho, grelhado', householdMeasure: '1 bife' });
      expect(Number(world.row('dietItemSubstitute', { id: SUB_PATINHO }).proteinPer100g)).toBe(35.9);
      expect(Number(world.row('dietItemSubstitute', { id: SUB_EGG }).quantity)).toBe(295.38);
    });

    it('should keep the substitutes in the snapshot order even when rows are read back unordered', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan.meals[0].options[0].items[0].substitutes.map((substitute) => substitute.id)).toEqual([SUB_PATINHO, SUB_EGG]);
    });

    it('should write strictly increasing createdAt values on the substitutes of an item, in snapshot order', async () => {
      const world = pendingWorld();

      await discard(world);

      const patinho = world.row('dietItemSubstitute', { id: SUB_PATINHO });
      const egg = world.row('dietItemSubstitute', { id: SUB_EGG });
      expect(new Date(patinho.createdAt).getTime()).toBeLessThan(new Date(egg.createdAt).getTime());
    });

    it('should restore option positions of the snapshot', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(world.rows('dietMealOption', { mealId: MEAL_BREAKFAST }).map((row) => [row.id, row.position]).sort()).toEqual([
        [OPTION_BREAKFAST_1, 1],
        [OPTION_BREAKFAST_2, 2],
      ]);
    });
  });

  describe('deleted custom food', () => {
    it('should restore an item and a substitute whose custom food was deleted with a null foodId, without failing', async () => {
      const world = pendingWorld();
      const { meals } = world.row('dietProtocol', { id: PLAN_ID }).publishedSnapshot;
      world.remove('food', { id: { in: [CUSTOM_BREAD, CUSTOM_EGG] } });

      const plan = await discard(world);

      expect(plan.meals).toEqual(withFoodIdsNulled(meals, [CUSTOM_BREAD, CUSTOM_EGG]));
    });

    it('should keep the name, source and nutrients of the snapshot for the item of the deleted food', async () => {
      const world = pendingWorld();
      world.remove('food', { id: CUSTOM_BREAD });

      await discard(world);

      const bread = world.row('dietFoodItem', { id: ITEM_BREAD });
      expect(bread).toMatchObject({ foodId: null, name: 'Pão caseiro', source: FoodSource.CUSTOM });
      expect(Number(bread.kcalPer100g)).toBe(280);
    });

    it('should keep the foodId of foods that still exist', async () => {
      const world = pendingWorld();
      world.remove('food', { id: CUSTOM_EGG });

      await discard(world);

      expect(world.row('dietFoodItem', { id: ITEM_CHICKEN }).foodId).toBe(FOOD_CHICKEN);
      expect(world.row('dietFoodItem', { id: ITEM_BREAD }).foodId).toBe(CUSTOM_BREAD);
      expect(world.row('dietItemSubstitute', { id: SUB_EGG }).foodId).toBeNull();
    });
  });

  describe('guidance and goals', () => {
    it('should restore the guidance of the snapshot', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan.guidance).toEqual(PUBLISHED_GUIDANCE);
    });

    it('should write the snapshot guidance into the plan row columns', async () => {
      const world = pendingWorld();

      await discard(world);

      expect(world.row('dietProtocol', { id: PLAN_ID })).toMatchObject(PUBLISHED_GUIDANCE);
    });

    it('should restore the goals when the snapshot has goals', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan.goals).toEqual(PUBLISHED_GOALS);
    });

    it('should leave the current goals as they are when the snapshot predates goals', async () => {
      const legacySnapshot = withoutGoals(publishedSnapshot(publishedTreeRows()));
      const world = pendingWorld({ snapshot: legacySnapshot });

      const plan = await discard(world);

      expect(plan.goals).toEqual(DRAFT_GOALS);
    });

    it('should still restore menu and guidance from a snapshot without goals', async () => {
      const legacySnapshot = withoutGoals(publishedSnapshot(publishedTreeRows()));
      const world = pendingWorld({ snapshot: legacySnapshot });

      const plan = await discard(world);

      expect(plan.meals).toEqual(legacySnapshot.meals);
      expect(plan.guidance).toEqual(PUBLISHED_GUIDANCE);
    });
  });

  describe('publication state', () => {
    it('should clear hasUnpublishedChanges on the row and in the returned Plan', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(world.row('dietProtocol', { id: PLAN_ID }).hasUnpublishedChanges).toBe(false);
      expect(plan).toMatchObject({ status: PlanStatus.PUBLISHED, hasUnpublishedChanges: false });
    });

    it('should not change status, version, publishedAt, firstPublishedAt or publishedSnapshot', async () => {
      const world = pendingWorld();
      const before = world.row('dietProtocol', { id: PLAN_ID });

      await discard(world);

      const after = world.row('dietProtocol', { id: PLAN_ID });
      expect(after).toMatchObject({
        status: PlanStatus.PUBLISHED,
        version: PUBLISHED_VERSION,
        publishedAt: PUBLISHED_AT,
        firstPublishedAt: FIRST_PUBLISHED_AT,
      });
      expect(after.publishedSnapshot).toEqual(before.publishedSnapshot);
    });

    it('should return the version and publish date of the last publish', async () => {
      const world = pendingWorld();

      const plan = await discard(world);

      expect(plan).toMatchObject({ version: PUBLISHED_VERSION, publishedAt: PUBLISHED_AT.toISOString() });
    });
  });

  describe('no pending changes (idempotent)', () => {
    it('should return the Plan unchanged', async () => {
      const world = publishedWorld();
      const before = await loadPlanView(world.prisma, { nutritionistId: NUTRITIONIST_ID, planId: PLAN_ID });

      const plan = await discard(world);

      expect(plan).toEqual(before);
    });

    it('should not rewrite the meal tree', async () => {
      const world = publishedWorld();

      await discard(world);

      expect(treeWrites(world)).toEqual([]);
    });

    it('should answer the same Plan when called twice in a row', async () => {
      const world = pendingWorld();

      const first = await discard(world);
      const second = await discard(world);

      expect(second).toEqual(first);
    });
  });

  describe('plan never published', () => {
    const draftWorld = () => {
      const tree = publishedTreeRows();
      const planRow = {
        ...planColumns(DRAFT_GOALS, DRAFT_GUIDANCE),
        status: PlanStatus.DRAFT,
        version: 0,
        publishedAt: null,
        firstPublishedAt: null,
        publishedSnapshot: null,
        hasUnpublishedChanges: true,
      };
      return createNutritionPlanWorld({ food: foodRows(), dietProtocol: [planRow], ...tree });
    };

    it('should reject with 422 NUTRITION_PLAN_NOT_PUBLISHED / nutrition.plan.notPublished', async () => {
      const world = draftWorld();

      await expect(discard(world)).rejects.toMatchObject({
        httpStatus: NOT_PUBLISHED_STATUS,
        error: NOT_PUBLISHED_ERROR,
        messageCode: NOT_PUBLISHED_MESSAGE_CODE,
        message: expect.any(String),
      });
    });

    it('should use the nutrition constants for the error', async () => {
      const world = draftWorld();

      await expect(discard(world)).rejects.toMatchObject({
        error: NutritionErrorCode.PLAN_NOT_PUBLISHED,
        messageCode: NutritionMessageCode.PLAN_NOT_PUBLISHED,
      });
      expect(NutritionErrorCode.PLAN_NOT_PUBLISHED).toBe(NOT_PUBLISHED_ERROR);
    });

    it('should leave the draft untouched', async () => {
      const world = draftWorld();
      const before = { plan: world.row('dietProtocol', { id: PLAN_ID }), meals: idsOf(world, 'dietMeal'), items: idsOf(world, 'dietFoodItem') };

      await discard(world).catch(() => null);

      expect({ plan: world.row('dietProtocol', { id: PLAN_ID }), meals: idsOf(world, 'dietMeal'), items: idsOf(world, 'dietFoodItem') }).toEqual(before);
    });
  });

  describe('ownership', () => {
    it('should answer 404 nutrition.plan.notFound for a plan that does not exist', async () => {
      const world = pendingWorld();

      await expect(discard(world, { planId: MISSING_PLAN_ID })).rejects.toMatchObject({
        httpStatus: NOT_FOUND_STATUS,
        error: NutritionErrorCode.PLAN_NOT_FOUND,
        messageCode: NutritionMessageCode.PLAN_NOT_FOUND,
      });
    });

    it("should answer 404 for another nutritionist's plan and leave it untouched", async () => {
      const world = pendingWorld();
      const before = idsOf(world, 'dietMeal');

      await expect(discard(world, { nutritionistId: OTHER_NUTRITIONIST_ID })).rejects.toMatchObject({
        httpStatus: NOT_FOUND_STATUS,
        error: NutritionErrorCode.PLAN_NOT_FOUND,
      });
      expect(idsOf(world, 'dietMeal')).toEqual(before);
      expect(world.row('dietProtocol', { id: PLAN_ID }).hasUnpublishedChanges).toBe(true);
    });

    it('should propagate the 404 of an unlinked patient without writing', async () => {
      const world = pendingWorld();
      const unlinked = new NotFoundAppError({ error: NutritionErrorCode.PATIENT_NOT_FOUND, messageCode: NutritionMessageCode.PATIENT_NOT_FOUND, message: 'Patient not found.' });
      requirePatientLink.mockRejectedValue(unlinked);

      await expect(discard(world)).rejects.toBe(unlinked);
      expect(world.writes()).toEqual([]);
    });
  });

  describe('transaction and lock', () => {
    it('should do every write inside a transaction', async () => {
      const world = pendingWorld();

      await discard(world);

      const writes = world.writes();
      expect(writes.length).toBeGreaterThan(0);
      expect(writes.filter((entry) => entry.scope === 'root')).toEqual([]);
    });

    it('should lock the plan row (lockDietProtocolForUpdate) in the same transaction before the first write', async () => {
      const world = pendingWorld();

      await discard(world);

      const lockIndex = world.log.findIndex(isPlanLock);
      const firstWriteIndex = world.log.findIndex((entry) => entry.write);
      expect(lockIndex).toBeGreaterThanOrEqual(0);
      expect(lockIndex).toBeLessThan(firstWriteIndex);
      expect(world.log[lockIndex].scope).toBe(world.log[firstWriteIndex].scope);
    });

    it('should read the plan row under the lock (inside the transaction, after locking)', async () => {
      const world = pendingWorld();

      await discard(world);

      const lockIndex = world.log.findIndex(isPlanLock);
      const lockScope = world.log[lockIndex].scope;
      const planReadUnderLock = world.log
        .slice(lockIndex + 1)
        .some((entry) => entry.scope === lockScope && entry.model === 'dietProtocol' && !entry.write && entry.method.startsWith('find'));
      expect(planReadUnderLock).toBe(true);
    });

    it('should leave the draft as it was when a write fails mid-restore (rolled back)', async () => {
      const world = pendingWorld();
      const before = idsOf(world, 'dietMeal');
      world.failInsertsInto('dietItemSubstitute');

      await expect(discard(world)).rejects.toThrow();

      expect(idsOf(world, 'dietMeal')).toEqual(before);
      expect(world.row('dietProtocol', { id: PLAN_ID }).hasUnpublishedChanges).toBe(true);
    });
  });
});
