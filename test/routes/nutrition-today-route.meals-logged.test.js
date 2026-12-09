import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));
vi.mock('../../src/services/nutrition-today-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getToday: vi.fn(),
  setMealLog: vi.fn(),
  undoMealLog: vi.fn(),
}));

import { setupApp } from '../helpers/setup-app.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { MealLogStatus } from '../../src/constants/nutrition.js';
import { getToday, setMealLog, undoMealLog } from '../../src/services/nutrition-today-service.js';
import { getTodaySchema, putMealSchema, deleteMealSchema } from '../../api/schemas/nutrition-today-route.schema.js';

const HOOK_TIMEOUT_MS = 60_000;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const USER_EMAIL = 'patient@example.com';
const PLAN_ID = '2f3e4d5c-6b7a-4980-a1b2-c3d4e5f6a7b8';
const MEAL_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const DATE = '2026-12-09';
const MEALS_DONE = 1;
const MEALS_LOGGED = 2;
const MEALS_TOTAL = 4;
const MEAL_URL = `/my/nutrition/days/${DATE}/meals/${MEAL_ID}`;
const SCHEMAS = [
  ['GET /my/nutrition/today', getTodaySchema],
  ['PUT /my/nutrition/days/:date/meals/:mealId', putMealSchema],
  ['DELETE /my/nutrition/days/:date/meals/:mealId', deleteMealSchema],
];

// Builds the today view the service returns, with one done and one "different" meal.
function todayView() {
  return {
    date: DATE,
    plan: {
      id: PLAN_ID,
      version: 1,
      nutritionist: { firstName: 'Ana', lastName: 'Nutri', avatarUrl: null },
      patientMessage: null,
      water: { targetMl: 2000, consumedMl: 0, cupMl: 250 },
      freeMeal: null,
      supplements: [],
      meals: [],
      mealsDone: MEALS_DONE,
      mealsLogged: MEALS_LOGGED,
      mealsTotal: MEALS_TOTAL,
      nextMealId: null,
    },
  };
}

describe('mealsLogged in the patient nutrition responses (nutrition-today-route.js)', () => {
  let app;

  const auth = () => ({
    authorization: `Bearer ${app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles: [], status: UserStatus.ACTIVE })}`,
  });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (app) await app.close();
  }, HOOK_TIMEOUT_MS);

  beforeEach(() => {
    getToday.mockResolvedValue(todayView());
    setMealLog.mockResolvedValue(todayView());
    undoMealLog.mockResolvedValue(todayView());
  });

  describe('response schema', () => {
    it.each(SCHEMAS)('should declare plan.mealsLogged as an integer in the 200 response of %s', (_label, schema) => {
      expect(schema.response[200].properties.plan.properties.mealsLogged).toMatchObject({ type: 'integer' });
    });

    it('should keep declaring mealsDone as an integer', () => {
      expect(getTodaySchema.response[200].properties.plan.properties.mealsDone).toMatchObject({ type: 'integer' });
    });
  });

  describe('serialisation', () => {
    it('should serialise mealsLogged next to mealsDone on GET /my/nutrition/today', async () => {
      const res = await app.inject({ method: 'GET', url: `/my/nutrition/today?date=${DATE}`, headers: auth() });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().plan).toMatchObject({ mealsLogged: MEALS_LOGGED, mealsDone: MEALS_DONE, mealsTotal: MEALS_TOTAL });
    });

    it('should serialise mealsLogged on PUT /my/nutrition/days/:date/meals/:mealId', async () => {
      const res = await app.inject({ method: 'PUT', url: MEAL_URL, headers: auth(), payload: { status: MealLogStatus.DIFFERENT } });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().plan).toMatchObject({ mealsLogged: MEALS_LOGGED, mealsDone: MEALS_DONE });
    });

    it('should serialise mealsLogged on DELETE /my/nutrition/days/:date/meals/:mealId', async () => {
      const res = await app.inject({ method: 'DELETE', url: MEAL_URL, headers: auth() });

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().plan).toMatchObject({ mealsLogged: MEALS_LOGGED, mealsDone: MEALS_DONE });
    });

    it('should keep serialising plan null without a published plan', async () => {
      getToday.mockResolvedValue({ date: DATE, plan: null });

      const res = await app.inject({ method: 'GET', url: `/my/nutrition/today?date=${DATE}`, headers: auth() });

      expect(res.json()).toEqual({ date: DATE, plan: null });
    });
  });
});
