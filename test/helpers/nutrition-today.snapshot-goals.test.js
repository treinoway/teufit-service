import { describe, it, expect } from 'vitest';
import { buildToday } from '../../src/helpers/nutrition-today.js';
import { getTodaySchema } from '../../api/schemas/nutrition-today-route.schema.js';
import { BmrFormula, Objective } from '../../src/constants/nutrition.js';

const DATE = '2026-12-28';
const GOAL_KEYS = ['bmrFormula', 'activityFactor', 'activities', 'objective', 'kcalTarget', 'proteinPerKg', 'fatPerKg', 'carbPerKg', 'carbIsRemainder', 'fiberMinG'];

// Snapshot as stored after this delivery: goals frozen next to guidance and meals.
function snapshotWithGoals() {
  return {
    id: 'plan-1',
    version: 2,
    nutritionist: { firstName: 'Ana', lastName: 'Nutri', avatarUrl: null },
    goals: {
      bmrFormula: BmrFormula.MIFFLIN,
      activityFactor: 1.375,
      activities: [],
      objective: Objective.DEFICIT_10,
      kcalTarget: 1800,
      proteinPerKg: 2,
      fatPerKg: 1,
      carbPerKg: null,
      carbIsRemainder: true,
      fiberMinG: 25,
    },
    guidance: { waterTargetMl: 2000, freeMealsPerWeek: 0, freeMealText: null, supplements: [], observations: 'Interna', patientMessage: null },
    meals: [],
  };
}

describe('patient today view does not expose the snapshot goals (nutrition-today.js)', () => {
  it('should not copy the goals block into the today plan', () => {
    const today = buildToday({ date: DATE, snapshot: snapshotWithGoals(), mealLogs: [], swapLogs: [], waterMl: 0 });

    expect(today.plan).not.toHaveProperty('goals');
  });

  it('should not expose any goals field at any level of the today plan', () => {
    const today = buildToday({ date: DATE, snapshot: snapshotWithGoals(), mealLogs: [], swapLogs: [], waterMl: 0 });

    const serialised = JSON.stringify(today);
    GOAL_KEYS.forEach((key) => expect(serialised).not.toContain(`"${key}"`));
  });

  it('should not declare goals in the GET /my/nutrition/today response schema', () => {
    expect(getTodaySchema.response[200].properties.plan.properties).not.toHaveProperty('goals');
  });
});
