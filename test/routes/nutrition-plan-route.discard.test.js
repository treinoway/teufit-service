import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { nutritionist: { findFirst: vi.fn() } } }));
vi.mock('../../src/services/nutrition-plan-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  discardPlanChanges: vi.fn(),
}));

import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { AppError, NotFoundAppError } from '../../src/errors/app-error.js';
import { buildPlanView, buildSnapshot } from '../../src/helpers/nutrition-plan-view.js';
import { BmrFormula, Objective, PlanStatus, Sex, NutritionErrorCode, NutritionMessageCode } from '../../src/constants/nutrition.js';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { discardPlanChanges } from '../../src/services/nutrition-plan-service.js';

const HOOK_TIMEOUT_MS = 60_000;
const USER_ID = '7d0f2b1c-6f0e-4a55-9f0e-0c1d2e3f4a5b';
const USER_EMAIL = 'nutri@example.com';
const NUTRITIONIST_ID = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
const PATIENT_ID = '3b1f8a52-4c9e-4d7a-8a55-1f2e3d4c5b6a';
const PLAN_ID = '2f3e4d5c-6b7a-4980-a1b2-c3d4e5f6a7b8';
const INVALID_PLAN_ID = 'not-a-uuid';
const PUBLISHED_AT = new Date('2026-12-20T10:00:00.000Z');
const PUBLISHED_VERSION = 2;
const NOT_PUBLISHED_STATUS = 422;
const NOT_PUBLISHED_ERROR = 'NUTRITION_PLAN_NOT_PUBLISHED';
const NOT_PUBLISHED_MESSAGE_CODE = 'nutrition.plan.notPublished';
const SHEET = Object.freeze({ sex: Sex.FEMALE, age: 29, weightKg: 66, heightCm: 165, bodyFatPct: 28 });
const NON_NUTRITIONIST_ROLES = [
  ['no role', []],
  ['the trainer role', [Roles.TRAINER]],
];

// Builds the Plan the service returns after a discard (published, no pending changes).
function discardedPlan() {
  return buildPlanView(
    {
      id: PLAN_ID,
      assigneeId: PATIENT_ID,
      status: PlanStatus.PUBLISHED,
      version: PUBLISHED_VERSION,
      publishedAt: PUBLISHED_AT,
      hasUnpublishedChanges: false,
      bmrFormula: BmrFormula.MIFFLIN,
      activityFactor: 1.375,
      activities: [],
      objective: Objective.MAINTAIN,
      kcalTarget: 2000,
      proteinPerKg: 2,
      fatPerKg: 1,
      carbPerKg: null,
      carbIsRemainder: true,
      fiberMinG: null,
      waterTargetMl: 2000,
      freeMealsPerWeek: 1,
      freeMealText: 'Pizza',
      supplements: [],
      observations: null,
      patientMessage: 'Bom dia!',
      meals: [],
    },
    SHEET,
  );
}

// Builds the 422 the service throws for a plan that was never published.
function notPublishedError() {
  return new AppError({
    httpStatus: NOT_PUBLISHED_STATUS,
    error: NOT_PUBLISHED_ERROR,
    messageCode: NOT_PUBLISHED_MESSAGE_CODE,
    message: 'Only a published plan can discard its changes.',
  });
}

describe('POST /nutritionist/plans/:planId/discard (nutrition-plan-route.js)', () => {
  let app;

  const tokenFor = (roles) => app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles, status: UserStatus.ACTIVE });
  const auth = (roles = [Roles.NUTRITIONIST]) => ({ authorization: `Bearer ${tokenFor(roles)}` });
  const discardUrl = (planId = PLAN_ID) => `/nutritionist/plans/${planId}/discard`;
  const postDiscard = (options = {}) => app.inject({ method: 'POST', url: discardUrl(), headers: auth(), ...options });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (app) await app.close();
  }, HOOK_TIMEOUT_MS);

  beforeEach(() => {
    prisma.nutritionist.findFirst.mockResolvedValue({ id: NUTRITIONIST_ID });
    discardPlanChanges.mockResolvedValue(discardedPlan());
  });

  describe('access control', () => {
    it('should answer 401 without a token and not reach the service', async () => {
      const res = await postDiscard({ headers: {} });

      expect(res.statusCode).toBe(401);
      expect(discardPlanChanges).not.toHaveBeenCalled();
    });

    it.each(NON_NUTRITIONIST_ROLES)('should answer 403 for a user with %s and not reach the service', async (_label, roles) => {
      const res = await postDiscard({ headers: auth(roles) });

      expect(res.statusCode).toBe(403);
      expect(discardPlanChanges).not.toHaveBeenCalled();
    });

    it('should answer 400 VALIDATION_ERROR for a planId that is not a uuid', async () => {
      const res = await app.inject({ method: 'POST', url: discardUrl(INVALID_PLAN_ID), headers: auth() });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
      expect(discardPlanChanges).not.toHaveBeenCalled();
    });
  });

  describe('success', () => {
    it('should answer 200 with the Plan returned by the service (no body needed)', async () => {
      const res = await postDiscard();

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toMatchObject({
        id: PLAN_ID,
        patientId: PATIENT_ID,
        status: PlanStatus.PUBLISHED,
        version: PUBLISHED_VERSION,
        publishedAt: PUBLISHED_AT.toISOString(),
        hasUnpublishedChanges: false,
        meals: [],
      });
    });

    it('should call discardPlanChanges with the nutritionist and the plan id', async () => {
      await postDiscard();

      expect(discardPlanChanges).toHaveBeenCalledTimes(1);
      expect(discardPlanChanges).toHaveBeenCalledWith(expect.anything(), { nutritionistId: NUTRITIONIST_ID, planId: PLAN_ID });
    });

    it('should serialise through the Plan schema (the snapshot with goals never leaks)', async () => {
      const plan = discardedPlan();
      discardPlanChanges.mockResolvedValue({ ...plan, publishedSnapshot: buildSnapshot(plan, { firstName: 'Ana' }) });

      const res = await postDiscard();

      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).not.toHaveProperty('publishedSnapshot');
      expect(res.json().goals).toMatchObject({ kcalTarget: 2000 });
    });

    it('should return every key of the Plan contract', async () => {
      const res = await postDiscard();

      expect(Object.keys(res.json()).sort()).toEqual(Object.keys(discardedPlan()).sort());
    });
  });

  describe('errors', () => {
    it('should answer 422 with the unified contract and the pt-BR message for a plan never published', async () => {
      discardPlanChanges.mockRejectedValue(notPublishedError());

      const res = await postDiscard();

      expect(res.statusCode).toBe(NOT_PUBLISHED_STATUS);
      expect(ptBR.errors[NOT_PUBLISHED_MESSAGE_CODE]).toEqual(expect.any(String));
      expect(res.json()).toMatchObject({
        error: NOT_PUBLISHED_ERROR,
        messageCode: NOT_PUBLISHED_MESSAGE_CODE,
        message: ptBR.errors[NOT_PUBLISHED_MESSAGE_CODE],
      });
    });

    it('should translate the 422 message to en-US with the app-language header', async () => {
      discardPlanChanges.mockRejectedValue(notPublishedError());

      const res = await postDiscard({ headers: { ...auth(), 'app-language': 'en-US' } });

      expect(enUS.errors[NOT_PUBLISHED_MESSAGE_CODE]).toEqual(expect.any(String));
      expect(res.json().message).toBe(enUS.errors[NOT_PUBLISHED_MESSAGE_CODE]);
    });

    it('should answer 404 nutrition.plan.notFound when the service does not find the plan', async () => {
      discardPlanChanges.mockRejectedValue(
        new NotFoundAppError({ error: NutritionErrorCode.PLAN_NOT_FOUND, messageCode: NutritionMessageCode.PLAN_NOT_FOUND, message: 'Plan not found.' }),
      );

      const res = await postDiscard();

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: NutritionErrorCode.PLAN_NOT_FOUND, messageCode: NutritionMessageCode.PLAN_NOT_FOUND });
    });
  });
});
