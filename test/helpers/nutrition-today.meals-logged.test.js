import { describe, it, expect } from 'vitest';
import { buildToday } from '../../src/helpers/nutrition-today.js';
import { MealLogStatus } from '../../src/constants/nutrition.js';

const DATE = '2026-12-09';
const ZERO = { kcal: 0, protein: 0, carbs: 0, fat: 0, fiber: 0 };
const DONE_AT = new Date('2026-12-09T10:30:00.000Z');
const MEAL_IDS = ['m1', 'm2', 'm3', 'm4'];

// Test helper: builds a snapshot meal with one option and one item without substitutes.
function makeMeal(id, order) {
  const item = { id: `${id}-i1`, name: `Item ${id}`, householdMeasure: null, quantity: 100, unit: 'g', nutrients: ZERO, substitutes: [] };
  return { id, name: `Refeição ${id}`, time: '08:00', order, tip: null, options: [{ id: `${id}-o1`, position: 1, items: [item], totals: ZERO }] };
}

// Test helper: builds a published snapshot with four meals.
function makeSnapshot() {
  return {
    id: 'plan-1',
    version: 1,
    nutritionist: { firstName: 'Ana', lastName: 'Nutri', avatarUrl: null },
    guidance: { waterTargetMl: 2000, freeMealsPerWeek: 0, freeMealText: null, supplements: [], patientMessage: null },
    meals: MEAL_IDS.map((id, order) => makeMeal(id, order)),
  };
}

// Test helper: builds a meal log row with the given status.
function mealLog(mealId, status) {
  return { mealId, optionId: null, status, doneAt: DONE_AT, note: null };
}

// Test helper: builds the today view for the given meal logs.
function planFor(mealLogs, snapshot = makeSnapshot()) {
  return buildToday({ date: DATE, snapshot, mealLogs, swapLogs: [], waterMl: 0 }).plan;
}

describe('buildToday mealsLogged (nutrition-today.js)', () => {
  it('should count done and different meals in mealsLogged while mealsDone counts only done', () => {
    const logs = [mealLog('m1', MealLogStatus.DONE), mealLog('m2', MealLogStatus.DIFFERENT), mealLog('m3', MealLogStatus.DONE)];

    const plan = planFor(logs);

    expect(plan).toMatchObject({ mealsLogged: 3, mealsDone: 2, mealsTotal: 4 });
  });

  it('should count a different meal logged before a pending one', () => {
    const plan = planFor([mealLog('m1', MealLogStatus.DIFFERENT)]);

    expect(plan).toMatchObject({ mealsLogged: 1, mealsDone: 0, nextMealId: 'm2' });
  });

  it('should equal mealsTotal when every meal was eaten differently', () => {
    const plan = planFor(MEAL_IDS.map((id) => mealLog(id, MealLogStatus.DIFFERENT)));

    expect(plan).toMatchObject({ mealsLogged: MEAL_IDS.length, mealsDone: 0, mealsTotal: MEAL_IDS.length, nextMealId: null });
  });

  it('should be 0 when no meal was logged', () => {
    expect(planFor([]).mealsLogged).toBe(0);
  });

  it('should be 0 when the only logs choose an option without a status', () => {
    const plan = planFor([{ mealId: 'm1', optionId: 'm1-o1', status: null, doneAt: null, note: null }]);

    expect(plan.mealsLogged).toBe(0);
  });

  it('should ignore logs of meals that are not in the published snapshot', () => {
    const plan = planFor([mealLog('orphan', MealLogStatus.DIFFERENT), mealLog('m1', MealLogStatus.DONE)]);

    expect(plan.mealsLogged).toBe(1);
  });

  it('should keep returning plan null without a published snapshot', () => {
    const today = buildToday({ date: DATE, snapshot: null, mealLogs: [], swapLogs: [], waterMl: 0 });

    expect(today).toEqual({ date: DATE, plan: null });
  });
});
