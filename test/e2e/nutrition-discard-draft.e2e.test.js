import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { prisma } from '../../src/db.js';
import {
  createUser,
  createNutritionist,
  createLinkedPatient,
  birthDateForAge,
  seedFoods,
  getPlan,
  planWrite,
  getToday,
  buildPublishedPlan,
  saoPauloDate,
  auth,
  expectErrorContract,
} from '../helpers/nutrition-e2e.js';
import { MealLogStatus, PlanStatus, SwapBasis } from '../../src/constants/nutrition.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

// why: patient writes are limited to [first published day, today + 1], so the day follows the clock.
const DAY = saoPauloDate(0);
const UNKNOWN_PLAN_ID = '00000000-0000-4000-8000-000000000000';
const NOT_PUBLISHED_ERROR = 'NUTRITION_PLAN_NOT_PUBLISHED';
const NOT_PUBLISHED_MESSAGE_CODE = 'nutrition.plan.notPublished';
const PLAN_NOT_FOUND_ERROR = 'NUTRITION_PLAN_NOT_FOUND';
const PLAN_NOT_FOUND_MESSAGE_CODE = 'nutrition.plan.notFound';
const GOAL_KEYS = ['bmrFormula', 'activityFactor', 'activities', 'objective', 'kcalTarget', 'proteinPerKg', 'fatPerKg', 'carbPerKg', 'carbIsRemainder', 'fiberMinG'];

e2eDescribe('e2e: POST /nutritionist/plans/:planId/discard', () => {
  let app;
  let foods;
  let nutri;
  let patient;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    foods = await seedFoods();
    nutri = await createNutritionist(app);
    patient = await createLinkedPatient(app, nutri, { birthDate: birthDateForAge(29) });
  });

  const write = (method, url, payload) => planWrite(app, nutri, method, url, payload);
  const planUrl = (planId, suffix) => `/nutritionist/plans/${planId}/${suffix}`;
  const inject = (method, url, { payload, user = nutri, headers = {} } = {}) =>
    app.inject({ method, url, headers: { ...auth(user.accessToken), ...headers }, payload });
  const discard = (planId, options) => inject('POST', planUrl(planId, 'discard'), options);
  const planRow = (planId) =>
    prisma.dietProtocol.findUnique({
      where: { id: planId },
      select: { status: true, version: true, publishedAt: true, firstPublishedAt: true, publishedSnapshot: true, hasUnpublishedChanges: true },
    });

  async function publishedWithTwoSubstitutes() {
    const first = await buildPublishedPlan(app, nutri, patient.userId, foods);
    const chicken = first.meals[0].options[0].items[0];
    await write('POST', `/nutritionist/items/${chicken.id}/substitutes`, { foodId: foods.beansTaco.id });
    return write('POST', planUrl(first.id, 'publish'));
  }

  async function editEverything(published) {
    const [breakfast, lunch] = published.meals;
    const chicken = breakfast.options[0].items[0];
    await write('PATCH', `/nutritionist/items/${chicken.id}`, { quantity: 300, swapBasis: SwapBasis.KCAL });
    await write('DELETE', `/nutritionist/substitutes/${chicken.substitutes[0].id}`);
    await write('DELETE', `/nutritionist/meal-options/${breakfast.options[1].id}`);
    await write('DELETE', `/nutritionist/meals/${lunch.id}`);
    await write('POST', planUrl(published.id, 'meals'), { name: 'Ceia', time: '21:00' });
    await write('PATCH', `/nutritionist/meals/${breakfast.id}`, { name: 'Café reforçado', time: '06:30' });
    await write('PATCH', planUrl(published.id, 'guidance'), {
      waterTargetMl: 3500,
      freeMealsPerWeek: 2,
      freeMealText: 'Hambúrguer',
      supplements: [],
      observations: 'Nova observação',
      patientMessage: 'Mudou',
    });
    const edited = await write('PATCH', planUrl(published.id, 'goals'), { kcalTarget: 2600, proteinPerKg: 1.6 });
    expect(edited.hasUnpublishedChanges).toBe(true);
    return edited;
  }

  describe('restore of a published plan with pending changes', () => {
    let published;

    beforeEach(async () => {
      published = await publishedWithTwoSubstitutes();
    });

    it('should answer 200 with the Plan equal to the published one (same ids, order, guidance, goals)', async () => {
      await editEverything(published);

      const res = await discard(published.id);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual(published);
    });

    it('should return the published Plan on a later GET of the plan', async () => {
      await editEverything(published);
      await discard(published.id);

      const plan = await getPlan(app, nutri, patient.userId);

      expect(plan).toEqual(published);
    });

    it('should keep the substitutes in the published order', async () => {
      await editEverything(published);

      const res = await discard(published.id);

      const restored = res.json().meals[0].options[0].items[0].substitutes.map((substitute) => substitute.id);
      expect(restored).toEqual(published.meals[0].options[0].items[0].substitutes.map((substitute) => substitute.id));
      expect(restored).toHaveLength(2);
    });

    it('should restore the guidance and the goals of the publish', async () => {
      await editEverything(published);

      const res = await discard(published.id);

      expect(res.json()).toMatchObject({ guidance: published.guidance, goals: published.goals });
    });

    it('should clear the pending flag and keep the plan published', async () => {
      await editEverything(published);

      const res = await discard(published.id);

      expect(res.json()).toMatchObject({ status: PlanStatus.PUBLISHED, hasUnpublishedChanges: false });
    });

    it('should not change version, publishedAt, firstPublishedAt or the published snapshot', async () => {
      const before = await planRow(published.id);
      await editEverything(published);

      await discard(published.id);

      const after = await planRow(published.id);
      expect(after).toEqual({ ...before, hasUnpublishedChanges: false });
    });

    it('should keep the patient app on the same snapshot', async () => {
      const todayBefore = await getToday(app, patient, DAY);
      await editEverything(published);

      await discard(published.id);

      const todayAfter = await getToday(app, patient, DAY);
      expect(todayAfter.json()).toEqual(todayBefore.json());
    });

    it('should report the plan without pending changes on the patients list', async () => {
      await editEverything(published);
      await discard(published.id);

      const res = await inject('GET', '/nutritionist/patients');

      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).not.toContain('"hasUnpublishedChanges":true');
    });
  });

  describe('patient logs survive a discard followed by a new publish', () => {
    let published;
    let breakfast;
    let chicken;
    let patinho;

    beforeEach(async () => {
      published = await publishedWithTwoSubstitutes();
      [breakfast] = published.meals;
      chicken = breakfast.options[0].items[0];
      [patinho] = chicken.substitutes;
      const meal = await inject('PUT', `/my/nutrition/days/${DAY}/meals/${breakfast.id}`, { user: patient, payload: { status: MealLogStatus.DONE } });
      expect(meal.statusCode, meal.body).toBe(200);
      const swap = await inject('PUT', `/my/nutrition/days/${DAY}/items/${chicken.id}/swap`, { user: patient, payload: { substituteId: patinho.id } });
      expect(swap.statusCode, swap.body).toBe(200);
    });

    async function removeBreakfastDiscardAndRepublish() {
      await write('DELETE', `/nutritionist/meals/${breakfast.id}`);
      await write('POST', planUrl(published.id, 'meals'), { name: 'Café', time: '07:00' });
      const res = await discard(published.id);
      expect(res.statusCode, res.body).toBe(200);
      return write('POST', planUrl(published.id, 'publish'));
    }

    it('should keep the done meal and the swap of today valid after republishing', async () => {
      const republished = await removeBreakfastDiscardAndRepublish();

      const res = await getToday(app, patient, DAY);

      expect(res.statusCode, res.body).toBe(200);
      const todayBreakfast = res.json().plan.meals.find((meal) => meal.id === breakfast.id);
      expect(res.json().plan).toMatchObject({ version: republished.version, mealsDone: 1 });
      expect(todayBreakfast.status).toBe(MealLogStatus.DONE);
      expect(todayBreakfast.options[0].items[0]).toMatchObject({ id: chicken.id, swappedTo: { substituteId: patinho.id } });
    });

    it('should keep counting the done meal and the swap in the nutritionist adherence after republishing', async () => {
      await removeBreakfastDiscardAndRepublish();

      const res = await inject('GET', `/nutritionist/patients/${patient.userId}/overview`);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().adherence7d).toMatchObject({
        mealsDone: 1,
        swaps: { total: 1, topPair: { from: chicken.name, to: patinho.name } },
      });
    });

    it('should republish the same meal, item and substitute ids the logs point to', async () => {
      const republished = await removeBreakfastDiscardAndRepublish();

      expect(republished.meals[0].id).toBe(breakfast.id);
      expect(republished.meals[0].options[0].items[0].id).toBe(chicken.id);
      expect(republished.meals[0].options[0].items[0].substitutes[0].id).toBe(patinho.id);
    });
  });

  describe('plan without pending changes', () => {
    it('should answer 200 with the Plan unchanged (idempotent)', async () => {
      const published = await buildPublishedPlan(app, nutri, patient.userId, foods);
      const before = await planRow(published.id);

      const res = await discard(published.id);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual(published);
      expect(await planRow(published.id)).toEqual(before);
    });

    it('should answer the same Plan on a second discard', async () => {
      const published = await publishedWithTwoSubstitutes();
      await editEverything(published);

      const first = await discard(published.id);
      const second = await discard(published.id);

      expect(second.statusCode, second.body).toBe(200);
      expect(second.json()).toEqual(first.json());
    });
  });

  describe('plan never published', () => {
    it('should answer 422 NUTRITION_PLAN_NOT_PUBLISHED / nutrition.plan.notPublished with the unified contract', async () => {
      const draft = await getPlan(app, nutri, patient.userId);
      await write('POST', planUrl(draft.id, 'meals'), { name: 'Café', time: '07:00' });

      const res = await discard(draft.id);

      const body = expectErrorContract(res, { statusCode: 422, error: NOT_PUBLISHED_ERROR, messageCode: NOT_PUBLISHED_MESSAGE_CODE });
      expect(body.message.trim().length).toBeGreaterThan(0);
    });

    it('should translate the 422 message by app-language', async () => {
      const draft = await getPlan(app, nutri, patient.userId);

      const ptBR = await discard(draft.id);
      const enUS = await discard(draft.id, { headers: { 'app-language': 'en-US' } });

      expect(enUS.json().messageCode).toBe(NOT_PUBLISHED_MESSAGE_CODE);
      expect(enUS.json().message).not.toBe(ptBR.json().message);
    });

    it('should leave the draft untouched', async () => {
      const draft = await getPlan(app, nutri, patient.userId);
      const withMeal = await write('POST', planUrl(draft.id, 'meals'), { name: 'Café', time: '07:00' });

      await discard(draft.id);

      expect(await getPlan(app, nutri, patient.userId)).toEqual(withMeal);
    });
  });

  describe('access control', () => {
    it('should answer 401 without authentication', async () => {
      const published = await buildPublishedPlan(app, nutri, patient.userId, foods);

      const res = await app.inject({ method: 'POST', url: planUrl(published.id, 'discard') });

      expect(res.statusCode).toBe(401);
    });

    it('should answer 403 for a user without the nutritionist role', async () => {
      const published = await buildPublishedPlan(app, nutri, patient.userId, foods);
      const plain = await createUser(app);

      const res = await discard(published.id, { user: plain });

      expect(res.statusCode).toBe(403);
    });

    it("should answer 404 nutrition.plan.notFound for another nutritionist's plan and keep its pending changes", async () => {
      const published = await publishedWithTwoSubstitutes();
      await editEverything(published);
      const other = await createNutritionist(app);

      const res = await discard(published.id, { user: other });

      expectErrorContract(res, { statusCode: 404, error: PLAN_NOT_FOUND_ERROR, messageCode: PLAN_NOT_FOUND_MESSAGE_CODE });
      expect((await planRow(published.id)).hasUnpublishedChanges).toBe(true);
    });

    it('should answer 404 for a plan that does not exist', async () => {
      const res = await discard(UNKNOWN_PLAN_ID);

      expectErrorContract(res, { statusCode: 404, error: PLAN_NOT_FOUND_ERROR, messageCode: PLAN_NOT_FOUND_MESSAGE_CODE });
    });

    it('should answer 400 for a planId that is not a uuid', async () => {
      const res = await discard('not-a-uuid');

      expectErrorContract(res, { statusCode: 400, error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
    });
  });

  describe('goals in the published snapshot', () => {
    it('should store the goals in the snapshot on publish', async () => {
      const published = await buildPublishedPlan(app, nutri, patient.userId, foods);

      const row = await planRow(published.id);

      expect(row.publishedSnapshot.goals).toEqual(published.goals);
    });

    it('should not expose the goals to the patient on GET /my/nutrition/today', async () => {
      await buildPublishedPlan(app, nutri, patient.userId, foods);

      const res = await getToday(app, patient, DAY);

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().plan).not.toHaveProperty('goals');
      GOAL_KEYS.forEach((key) => expect(res.body).not.toContain(`"${key}"`));
    });
  });
});
