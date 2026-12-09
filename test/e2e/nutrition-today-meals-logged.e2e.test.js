import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import {
  createNutritionist,
  createLinkedPatient,
  seedFoods,
  getToday,
  buildPublishedPlan,
  saoPauloDate,
  auth,
} from '../helpers/nutrition-e2e.js';
import { MealLogStatus } from '../../src/constants/nutrition.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

// why: writes are limited to [first published day, today + 1], so the day follows the clock instead of a fixed date.
const DAY = saoPauloDate(0);
const MEALS_TOTAL = 2;

e2eDescribe('e2e: mealsLogged in /my/nutrition (patient app)', () => {
  let app;
  let nutri;
  let patient;
  let published;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const foods = await seedFoods();
    nutri = await createNutritionist(app);
    patient = await createLinkedPatient(app, nutri);
    published = await buildPublishedPlan(app, nutri, patient.userId, foods);
  });

  const mealUrl = (mealId) => `/my/nutrition/days/${DAY}/meals/${mealId}`;
  const breakfast = () => published.meals[0];
  const lunch = () => published.meals[1];
  const logMeal = (mealId, status) =>
    app.inject({ method: 'PUT', url: mealUrl(mealId), headers: auth(patient.accessToken), payload: { status } });
  const undoMeal = (mealId) => app.inject({ method: 'DELETE', url: mealUrl(mealId), headers: auth(patient.accessToken) });

  async function todayPlan() {
    const res = await getToday(app, patient, DAY);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().plan;
  }

  it('should return mealsLogged 0 before any meal is logged', async () => {
    const plan = await todayPlan();

    expect(plan).toMatchObject({ mealsLogged: 0, mealsDone: 0, mealsTotal: MEALS_TOTAL });
  });

  it('should count a "comi diferente" meal in mealsLogged but not in mealsDone on PUT', async () => {
    const res = await logMeal(breakfast().id, MealLogStatus.DIFFERENT);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().plan).toMatchObject({ mealsLogged: 1, mealsDone: 0 });
  });

  it('should count one done and one different meal as two logged on the PUT response', async () => {
    await logMeal(breakfast().id, MealLogStatus.DONE);

    const res = await logMeal(lunch().id, MealLogStatus.DIFFERENT);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().plan).toMatchObject({ mealsLogged: MEALS_TOTAL, mealsDone: 1, mealsTotal: MEALS_TOTAL, nextMealId: null });
  });

  it('should return the same counts on GET /my/nutrition/today after one done and one different meal', async () => {
    await logMeal(breakfast().id, MealLogStatus.DONE);
    await logMeal(lunch().id, MealLogStatus.DIFFERENT);

    const plan = await todayPlan();

    expect(plan).toMatchObject({ mealsLogged: MEALS_TOTAL, mealsDone: 1, mealsTotal: MEALS_TOTAL });
  });

  it('should decrease mealsLogged on the DELETE response when the different meal is undone', async () => {
    await logMeal(breakfast().id, MealLogStatus.DONE);
    await logMeal(lunch().id, MealLogStatus.DIFFERENT);

    const res = await undoMeal(lunch().id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().plan).toMatchObject({ mealsLogged: 1, mealsDone: 1, nextMealId: lunch().id });
  });

  it('should decrease both counts on the DELETE response when the done meal is undone', async () => {
    await logMeal(breakfast().id, MealLogStatus.DONE);
    await logMeal(lunch().id, MealLogStatus.DIFFERENT);

    const res = await undoMeal(breakfast().id);

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().plan).toMatchObject({ mealsLogged: 1, mealsDone: 0, nextMealId: breakfast().id });
  });

  it('should keep the nutritionist adherence counting only done meals when a different meal is logged', async () => {
    await logMeal(breakfast().id, MealLogStatus.DONE);
    await logMeal(lunch().id, MealLogStatus.DIFFERENT);

    const res = await app.inject({
      method: 'GET',
      url: `/nutritionist/patients/${patient.userId}/overview`,
      headers: auth(nutri.accessToken),
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().adherence7d).toMatchObject({ mealsDone: 1, ateDifferent: { total: 1 } });
  });
});
