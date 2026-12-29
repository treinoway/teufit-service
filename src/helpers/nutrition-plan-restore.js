import { per100gToColumns } from './nutrition-plan-view.js';

const GOAL_COLUMNS = Object.freeze([
  'bmrFormula',
  'activityFactor',
  'activities',
  'objective',
  'kcalTarget',
  'proteinPerKg',
  'fatPerKg',
  'carbPerKg',
  'carbIsRemainder',
  'fiberMinG',
]);

const GUIDANCE_COLUMNS = Object.freeze([
  'waterTargetMl',
  'freeMealsPerWeek',
  'freeMealText',
  'supplements',
  'observations',
  'patientMessage',
]);

// Row columns of a substitute view (no identity, no parent).
export function substituteColumns(substitute) {
  return {
    foodId: substitute.foodId,
    source: substitute.source,
    name: substitute.name,
    householdMeasure: substitute.householdMeasure,
    quantity: substitute.quantity,
    ...per100gToColumns(substitute.per100g),
  };
}

// Row columns of an item view (no identity, no parent, no substitutes).
export function itemColumns(item) {
  return {
    foodId: item.foodId,
    source: item.source,
    name: item.name,
    householdMeasure: item.householdMeasure,
    quantity: item.quantity,
    unit: item.unit,
    swapBasis: item.swapBasis,
    order: item.order,
    ...per100gToColumns(item.per100g),
  };
}

// Food ids referenced by the items and substitutes of a meals tree (no duplicates, no nulls).
export function collectFoodIds(meals) {
  const items = meals.flatMap((meal) => meal.options.flatMap((option) => option.items));
  const rows = items.flatMap((item) => [item, ...item.substitutes]);
  return [...new Set(rows.map((row) => row.foodId).filter((foodId) => foodId != null))];
}

// Clock handing out strictly increasing instants from a start, one millisecond apart.
export function createInstantSequence(start) {
  let offset = 0;
  return () => new Date(start.getTime() + offset++);
}

// Flat row of a snapshot substitute with its snapshot id, its item FK and the next creation instant.
function toSubstituteRow(substitute, itemId, context) {
  return {
    ...substituteColumns(substitute),
    id: substitute.id,
    dietFoodItemId: itemId,
    foodId: context.keepFoodId(substitute.foodId),
    createdAt: context.nextInstant(),
  };
}

// Flat row of a snapshot item with its snapshot id and its option FK (substitutes go in their own level).
function toItemRow(item, optionId, context) {
  return { ...itemColumns(item), id: item.id, dietMealOptionId: optionId, foodId: context.keepFoodId(item.foodId) };
}

// Flat row of a snapshot meal with its snapshot id and its plan FK.
function toMealRow(meal, planId) {
  return { id: meal.id, dietProtocolId: planId, name: meal.name, time: meal.time, order: meal.order, tip: meal.tip };
}

/**
 * Flat rows of each menu level (meals, options, items, substitutes) of the snapshot meals, in snapshot order, keeping every snapshot id.
 * @param {object[]} meals - snapshot meal views
 * @param {object} context - { planId, keepFoodId(foodId) -> foodId|null, nextInstant() -> Date }
 * @returns {{ meals: object[], options: object[], items: object[], substitutes: object[] }} data for one createMany per level, parents first
 */
export function toMenuRestoreRows(meals, context) {
  const rows = { meals: [], options: [], items: [], substitutes: [] };
  for (const meal of meals) {
    rows.meals.push(toMealRow(meal, context.planId));
    for (const option of meal.options) {
      rows.options.push({ id: option.id, mealId: meal.id, position: option.position });
      for (const item of option.items) {
        rows.items.push(toItemRow(item, option.id, context));
        rows.substitutes.push(...item.substitutes.map((substitute) => toSubstituteRow(substitute, item.id, context)));
      }
    }
  }
  return rows;
}

// Picks the given keys of an object (absent keys stay out).
function pickColumns(source, columns) {
  return Object.fromEntries(columns.filter((column) => column in source).map((column) => [column, source[column]]));
}

// Plan row columns restored from a snapshot: guidance always, goals only when the snapshot froze them.
export function restoredPlanColumns(snapshot) {
  return {
    ...pickColumns(snapshot.guidance, GUIDANCE_COLUMNS),
    ...(snapshot.goals ? pickColumns(snapshot.goals, GOAL_COLUMNS) : {}),
  };
}
