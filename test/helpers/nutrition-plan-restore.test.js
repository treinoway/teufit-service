import { describe, it, expect } from 'vitest';
import {
  substituteColumns,
  itemColumns,
  collectFoodIds,
  createInstantSequence,
  toMenuRestoreRows,
  restoredPlanColumns,
} from '../../src/helpers/nutrition-plan-restore.js';

const PLAN_ID = 'plan-1';
const START = new Date('2026-12-28T10:00:00.000Z');
const ONE_MS = 1;
const RICE_PER_100G = { kcal: 130, protein: 2.5, carbs: 28, fat: 0.3, fiber: 0.4 };
const BEANS_PER_100G = { kcal: 76, protein: 4.8, carbs: 13.6, fat: 0.5, fiber: 8.5 };
const CHICKEN_PER_100G = { kcal: 160, protein: 32, carbs: 0, fat: 3, fiber: 0 };
const DELETED_FOOD_ID = 'food-deleted';

// Test helper: builds a substitute view as the snapshot stores it.
function makeSubstituteView(overrides = {}) {
  return {
    id: 'sub-1',
    foodId: 'food-beans',
    name: 'Beans',
    source: 'TACO',
    householdMeasure: '1 ladle',
    quantity: 140,
    per100g: BEANS_PER_100G,
    nutrients: { kcal: 106.4, protein: 6.72, carbs: 19.04, fat: 0.7, fiber: 11.9 },
    ...overrides,
  };
}

// Test helper: builds an item view as the snapshot stores it.
function makeItemView(overrides = {}) {
  return {
    id: 'item-1',
    foodId: 'food-rice',
    name: 'Rice',
    source: 'TACO',
    householdMeasure: '2 spoons',
    quantity: 100,
    unit: 'g',
    swapBasis: 'carbs',
    order: 0,
    per100g: RICE_PER_100G,
    nutrients: { kcal: 130, protein: 2.5, carbs: 28, fat: 0.3, fiber: 0.4 },
    substitutes: [],
    ...overrides,
  };
}

// Test helper: builds a restore context keeping every food id but the deleted one.
function makeContext() {
  return {
    planId: PLAN_ID,
    keepFoodId: (foodId) => (foodId === DELETED_FOOD_ID ? null : foodId),
    nextInstant: createInstantSequence(START),
  };
}

// Test helper: builds a snapshot meal with two options, items and substitutes.
function makeSnapshotMeal() {
  return {
    id: 'meal-1',
    name: 'Lunch',
    time: '12:00',
    order: 2,
    tip: 'Eat slowly',
    totals: { kcal: 999 },
    options: [
      {
        id: 'option-1',
        position: 1,
        totals: { kcal: 1 },
        items: [
          makeItemView({
            id: 'item-a',
            order: 0,
            substitutes: [makeSubstituteView({ id: 'sub-a1' }), makeSubstituteView({ id: 'sub-a2', foodId: DELETED_FOOD_ID })],
          }),
          makeItemView({ id: 'item-b', order: 1, foodId: 'food-chicken', name: 'Chicken', per100g: CHICKEN_PER_100G }),
        ],
      },
      {
        id: 'option-3',
        position: 3,
        items: [makeItemView({ id: 'item-c', foodId: DELETED_FOOD_ID, substitutes: [makeSubstituteView({ id: 'sub-c1' })] })],
      },
    ],
  };
}

// Test helper: builds a second snapshot meal with one option, one item and one substitute.
function makeSecondMeal() {
  return {
    id: 'meal-2',
    name: 'Dinner',
    time: '19:00',
    order: 0,
    tip: null,
    options: [
      {
        id: 'option-2a',
        position: 2,
        items: [makeItemView({ id: 'item-d', order: 4, substitutes: [makeSubstituteView({ id: 'sub-d1' })] })],
      },
    ],
  };
}

// Test helper: builds a two-meal snapshot menu in snapshot order.
function makeMenu() {
  return [makeSnapshotMeal(), makeSecondMeal()];
}

describe('nutrition-plan-restore', () => {
  describe('substituteColumns', () => {
    it('should map a substitute view to its row columns with per100g spread into columns', () => {
      expect(substituteColumns(makeSubstituteView())).toEqual({
        foodId: 'food-beans',
        source: 'TACO',
        name: 'Beans',
        householdMeasure: '1 ladle',
        quantity: 140,
        kcalPer100g: BEANS_PER_100G.kcal,
        proteinPer100g: BEANS_PER_100G.protein,
        carbsPer100g: BEANS_PER_100G.carbs,
        fatPer100g: BEANS_PER_100G.fat,
        fiberPer100g: BEANS_PER_100G.fiber,
      });
    });

    it('should leave out the identity, view-only fields and the parent', () => {
      const columns = substituteColumns(makeSubstituteView({ dietFoodItemId: 'item-1', createdAt: START }));

      expect(columns).not.toHaveProperty('id');
      expect(columns).not.toHaveProperty('per100g');
      expect(columns).not.toHaveProperty('nutrients');
      expect(columns).not.toHaveProperty('dietFoodItemId');
      expect(columns).not.toHaveProperty('createdAt');
    });

    it('should keep a null food id and null nutrients as they are', () => {
      const per100g = { kcal: null, protein: null, carbs: null, fat: null, fiber: null };

      const columns = substituteColumns(makeSubstituteView({ foodId: null, householdMeasure: null, per100g }));

      expect(columns).toMatchObject({
        foodId: null,
        householdMeasure: null,
        kcalPer100g: null,
        proteinPer100g: null,
        carbsPer100g: null,
        fatPer100g: null,
        fiberPer100g: null,
      });
    });
  });

  describe('itemColumns', () => {
    it('should map an item view to its row columns with per100g spread into columns', () => {
      expect(itemColumns(makeItemView())).toEqual({
        foodId: 'food-rice',
        source: 'TACO',
        name: 'Rice',
        householdMeasure: '2 spoons',
        quantity: 100,
        unit: 'g',
        swapBasis: 'carbs',
        order: 0,
        kcalPer100g: RICE_PER_100G.kcal,
        proteinPer100g: RICE_PER_100G.protein,
        carbsPer100g: RICE_PER_100G.carbs,
        fatPer100g: RICE_PER_100G.fat,
        fiberPer100g: RICE_PER_100G.fiber,
      });
    });

    it('should leave out the identity, the substitutes, view-only fields and the parent', () => {
      const item = makeItemView({ substitutes: [makeSubstituteView()], dietMealOptionId: 'option-1' });

      const columns = itemColumns(item);

      expect(columns).not.toHaveProperty('id');
      expect(columns).not.toHaveProperty('substitutes');
      expect(columns).not.toHaveProperty('per100g');
      expect(columns).not.toHaveProperty('nutrients');
      expect(columns).not.toHaveProperty('dietMealOptionId');
    });
  });

  describe('collectFoodIds', () => {
    it('should collect the food ids of every item and substitute across meals and options', () => {
      const meals = [
        makeSnapshotMeal(),
        { options: [{ items: [makeItemView({ foodId: 'food-egg', substitutes: [makeSubstituteView({ foodId: 'food-tofu' })] })] }] },
      ];

      const foodIds = collectFoodIds(meals);

      expect([...foodIds].sort()).toEqual(['food-beans', 'food-chicken', 'food-deleted', 'food-egg', 'food-rice', 'food-tofu']);
    });

    it('should list each food id once', () => {
      const repeated = makeItemView({ foodId: 'food-rice', substitutes: [makeSubstituteView({ foodId: 'food-rice' })] });
      const meals = [{ options: [{ items: [repeated, makeItemView({ foodId: 'food-rice' })] }] }];

      expect(collectFoodIds(meals)).toEqual(['food-rice']);
    });

    it('should skip null and undefined food ids', () => {
      const custom = makeItemView({ foodId: null, substitutes: [makeSubstituteView({ foodId: undefined })] });
      const meals = [{ options: [{ items: [custom, makeItemView({ foodId: 'food-rice' })] }] }];

      expect(collectFoodIds(meals)).toEqual(['food-rice']);
    });

    it('should return an empty list for a menu without meals, options or items', () => {
      expect(collectFoodIds([])).toEqual([]);
      expect(collectFoodIds([{ options: [] }, { options: [{ items: [] }] }])).toEqual([]);
    });
  });

  describe('createInstantSequence', () => {
    it('should start at the given instant', () => {
      const next = createInstantSequence(START);

      expect(next()).toEqual(START);
    });

    it('should hand out strictly increasing instants one millisecond apart', () => {
      const next = createInstantSequence(START);

      const times = [next(), next(), next(), next()].map((instant) => instant.getTime());

      expect(times).toEqual([0, 1, 2, 3].map((step) => START.getTime() + step * ONE_MS));
    });

    it('should return a new Date each call without mutating the start', () => {
      const start = new Date(START);
      const next = createInstantSequence(start);

      const first = next();
      const second = next();

      expect(first).not.toBe(start);
      expect(second).not.toBe(first);
      expect(start).toEqual(START);
    });

    it('should keep independent counters per sequence', () => {
      const first = createInstantSequence(START);
      const second = createInstantSequence(START);
      first();
      first();

      expect(second()).toEqual(START);
    });
  });

  describe('toMenuRestoreRows', () => {
    it('should keep the snapshot meal id and columns and link it to the plan', () => {
      const { meals } = toMenuRestoreRows([makeSnapshotMeal()], makeContext());

      expect(meals).toEqual([{ id: 'meal-1', dietProtocolId: PLAN_ID, name: 'Lunch', time: '12:00', order: 2, tip: 'Eat slowly' }]);
    });

    it('should list the meals in snapshot order', () => {
      const { meals } = toMenuRestoreRows(makeMenu(), makeContext());

      expect(meals.map(({ id, order }) => ({ id, order }))).toEqual([
        { id: 'meal-1', order: 2 },
        { id: 'meal-2', order: 0 },
      ]);
    });

    it('should list the options in snapshot order with their ids, positions and meal FK', () => {
      const { options } = toMenuRestoreRows(makeMenu(), makeContext());

      expect(options).toEqual([
        { id: 'option-1', mealId: 'meal-1', position: 1 },
        { id: 'option-3', mealId: 'meal-1', position: 3 },
        { id: 'option-2a', mealId: 'meal-2', position: 2 },
      ]);
    });

    it('should list the items in snapshot order with their ids, orders and option FK', () => {
      const { items } = toMenuRestoreRows(makeMenu(), makeContext());

      expect(items.map(({ id, order, dietMealOptionId }) => ({ id, order, dietMealOptionId }))).toEqual([
        { id: 'item-a', order: 0, dietMealOptionId: 'option-1' },
        { id: 'item-b', order: 1, dietMealOptionId: 'option-1' },
        { id: 'item-c', order: 0, dietMealOptionId: 'option-3' },
        { id: 'item-d', order: 4, dietMealOptionId: 'option-2a' },
      ]);
    });

    it('should build an item row from its row columns, its snapshot id and its option FK', () => {
      const { items } = toMenuRestoreRows([makeSnapshotMeal()], makeContext());

      const chicken = makeItemView({ foodId: 'food-chicken', name: 'Chicken', per100g: CHICKEN_PER_100G, order: 1 });
      expect(items[1]).toEqual({ ...itemColumns(chicken), id: 'item-b', dietMealOptionId: 'option-1' });
    });

    it('should list the substitutes in snapshot order with their ids and item FK', () => {
      const { substitutes } = toMenuRestoreRows(makeMenu(), makeContext());

      expect(substitutes.map(({ id, dietFoodItemId }) => ({ id, dietFoodItemId }))).toEqual([
        { id: 'sub-a1', dietFoodItemId: 'item-a' },
        { id: 'sub-a2', dietFoodItemId: 'item-a' },
        { id: 'sub-c1', dietFoodItemId: 'item-c' },
        { id: 'sub-d1', dietFoodItemId: 'item-d' },
      ]);
    });

    it('should build a substitute row from its row columns, its snapshot id, its item FK and a creation instant', () => {
      const { substitutes } = toMenuRestoreRows([makeSnapshotMeal()], makeContext());

      expect(substitutes[0]).toEqual({
        ...substituteColumns(makeSubstituteView()),
        id: 'sub-a1',
        dietFoodItemId: 'item-a',
        createdAt: START,
      });
    });

    it('should null the food id of items and substitutes whose food no longer exists', () => {
      const { items, substitutes } = toMenuRestoreRows([makeSnapshotMeal()], makeContext());

      expect(items.map((item) => item.foodId)).toEqual(['food-rice', 'food-chicken', null]);
      expect(substitutes.map((substitute) => substitute.foodId)).toEqual(['food-beans', null, 'food-beans']);
    });

    it('should keep the snapshot name and nutrients when the food id is nulled', () => {
      const { items, substitutes } = toMenuRestoreRows([makeSnapshotMeal()], makeContext());

      const orphanItem = items.find((item) => item.id === 'item-c');
      const orphanSubstitute = substitutes.find((substitute) => substitute.id === 'sub-a2');
      expect(orphanItem).toMatchObject({ foodId: null, name: 'Rice', kcalPer100g: RICE_PER_100G.kcal, fiberPer100g: RICE_PER_100G.fiber });
      expect(orphanSubstitute).toMatchObject({ foodId: null, name: 'Beans', kcalPer100g: BEANS_PER_100G.kcal, fiberPer100g: BEANS_PER_100G.fiber });
    });

    it('should stamp the substitutes with strictly increasing creation instants across items, options and meals', () => {
      const { substitutes } = toMenuRestoreRows(makeMenu(), makeContext());

      const times = substitutes.map((substitute) => substitute.createdAt.getTime());
      expect(times).toEqual([0, 1, 2, 3].map((step) => START.getTime() + step * ONE_MS));
    });

    it('should not stamp meals, options or items with a creation instant', () => {
      const rows = toMenuRestoreRows(makeMenu(), makeContext());

      const stamped = [...rows.meals, ...rows.options, ...rows.items].filter((row) => 'createdAt' in row);
      expect(stamped).toEqual([]);
    });

    it('should not copy view-only keys or nested arrays of the snapshot', () => {
      const { meals, options, items, substitutes } = toMenuRestoreRows(makeMenu(), makeContext());

      expect(meals[0]).not.toHaveProperty('totals');
      expect(meals[0]).not.toHaveProperty('options');
      expect(options[0]).not.toHaveProperty('totals');
      expect(options[0]).not.toHaveProperty('items');
      expect(items[0]).not.toHaveProperty('nutrients');
      expect(items[0]).not.toHaveProperty('per100g');
      expect(items[0]).not.toHaveProperty('substitutes');
      expect(substitutes[0]).not.toHaveProperty('nutrients');
      expect(substitutes[0]).not.toHaveProperty('per100g');
    });

    it('should return empty rows for every level when the menu has no meals', () => {
      expect(toMenuRestoreRows([], makeContext())).toEqual({ meals: [], options: [], items: [], substitutes: [] });
    });

    it('should return only the meal row when the meal has no options', () => {
      const meal = { ...makeSnapshotMeal(), options: [] };

      const rows = toMenuRestoreRows([meal], makeContext());

      expect(rows).toMatchObject({ options: [], items: [], substitutes: [] });
      expect(rows.meals.map(({ id }) => id)).toEqual(['meal-1']);
    });

    it('should return the option row but no items or substitutes when the option has no items', () => {
      const meal = { ...makeSnapshotMeal(), options: [{ id: 'option-empty', position: 1, items: [] }] };

      const rows = toMenuRestoreRows([meal], makeContext());

      expect(rows.options).toEqual([{ id: 'option-empty', mealId: 'meal-1', position: 1 }]);
      expect(rows).toMatchObject({ items: [], substitutes: [] });
    });
  });

  describe('restoredPlanColumns', () => {
    const GUIDANCE = {
      waterTargetMl: 2500,
      freeMealsPerWeek: 1,
      freeMealText: 'Saturday dinner',
      supplements: 'Creatine 5 g',
      observations: 'No lactose',
      patientMessage: 'Keep going',
    };
    const GOALS = {
      bmrFormula: 'MIFFLIN',
      activityFactor: 1.55,
      activities: [{ name: 'Running', minutesPerWeek: 120 }],
      objective: 'LOSE',
      kcalTarget: 1800,
      proteinPerKg: 2,
      fatPerKg: 0.8,
      carbPerKg: null,
      carbIsRemainder: true,
      fiberMinG: 25,
    };

    it('should restore the guidance and the goals when the snapshot froze both', () => {
      expect(restoredPlanColumns({ guidance: GUIDANCE, goals: GOALS })).toEqual({ ...GUIDANCE, ...GOALS });
    });

    it('should restore only the guidance when the snapshot has no goals', () => {
      expect(restoredPlanColumns({ guidance: GUIDANCE })).toEqual(GUIDANCE);
    });

    it('should restore only the guidance when the snapshot goals are null', () => {
      expect(restoredPlanColumns({ guidance: GUIDANCE, goals: null })).toEqual(GUIDANCE);
    });

    it('should keep null guidance and goal values so cleared fields are restored as cleared', () => {
      const guidance = { ...GUIDANCE, supplements: null, observations: null };
      const goals = { ...GOALS, kcalTarget: null };

      const columns = restoredPlanColumns({ guidance, goals });

      expect(columns).toMatchObject({ supplements: null, observations: null, kcalTarget: null });
    });

    it('should leave out guidance and goal columns the snapshot does not have', () => {
      const columns = restoredPlanColumns({ guidance: { waterTargetMl: 2000 }, goals: { kcalTarget: 1500 } });

      expect(columns).toEqual({ waterTargetMl: 2000, kcalTarget: 1500 });
    });

    it('should not copy unknown keys of the guidance or the goals', () => {
      const guidance = { ...GUIDANCE, id: 'plan-1', status: 'PUBLISHED' };
      const goals = { ...GOALS, computed: { bmr: 1600 }, hasUnpublishedChanges: true };

      const columns = restoredPlanColumns({ guidance, goals });

      expect(Object.keys(columns).sort()).toEqual([...Object.keys(GUIDANCE), ...Object.keys(GOALS)].sort());
    });

    it('should not copy snapshot keys outside guidance and goals', () => {
      const columns = restoredPlanColumns({ guidance: GUIDANCE, goals: GOALS, meals: [], name: 'Plan', version: 3 });

      expect(columns).not.toHaveProperty('meals');
      expect(columns).not.toHaveProperty('name');
      expect(columns).not.toHaveProperty('version');
    });
  });
});
