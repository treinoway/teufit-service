import { describe, it, expect } from 'vitest';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { NutritionErrorCode, NutritionMessageCode } from '../../src/constants/nutrition.js';

const NOT_PUBLISHED_ERROR = 'NUTRITION_PLAN_NOT_PUBLISHED';
const NOT_PUBLISHED_MESSAGE_CODE = 'nutrition.plan.notPublished';
const EXISTING_PLAN_ERRORS = { PLAN_NOT_FOUND: 'NUTRITION_PLAN_NOT_FOUND', PLAN_NO_MEALS: 'NUTRITION_PLAN_NO_MEALS', PLAN_NO_KCAL_TARGET: 'NUTRITION_PLAN_NO_KCAL_TARGET' };
const EXISTING_PLAN_MESSAGE_CODES = { PLAN_NOT_FOUND: 'nutrition.plan.notFound', PLAN_NO_MEALS: 'nutrition.plan.noMeals', PLAN_NO_KCAL_TARGET: 'nutrition.plan.noKcalTarget' };

describe('nutrition plan not published (discard of a never-published plan)', () => {
  describe('constants (src/constants/nutrition.js)', () => {
    it('should expose NutritionErrorCode.PLAN_NOT_PUBLISHED as NUTRITION_PLAN_NOT_PUBLISHED', () => {
      expect(NutritionErrorCode.PLAN_NOT_PUBLISHED).toBe(NOT_PUBLISHED_ERROR);
    });

    it('should expose NutritionMessageCode.PLAN_NOT_PUBLISHED as nutrition.plan.notPublished', () => {
      expect(NutritionMessageCode.PLAN_NOT_PUBLISHED).toBe(NOT_PUBLISHED_MESSAGE_CODE);
    });

    it('should keep the existing plan error codes unchanged', () => {
      expect(NutritionErrorCode).toMatchObject(EXISTING_PLAN_ERRORS);
    });

    it('should keep the existing plan messageCodes unchanged', () => {
      expect(NutritionMessageCode).toMatchObject(EXISTING_PLAN_MESSAGE_CODES);
    });
  });

  describe.each([
    ['pt-BR', ptBR],
    ['en-US', enUS],
  ])('%s locale', (_name, locale) => {
    it('should translate nutrition.plan.notPublished', () => {
      expect(locale.errors[NOT_PUBLISHED_MESSAGE_CODE]).toEqual(expect.any(String));
      expect(locale.errors[NOT_PUBLISHED_MESSAGE_CODE].trim().length).toBeGreaterThan(0);
    });
  });

  it('should have a distinct message per language', () => {
    expect(ptBR.errors[NOT_PUBLISHED_MESSAGE_CODE]).toEqual(expect.any(String));
    expect(ptBR.errors[NOT_PUBLISHED_MESSAGE_CODE]).not.toBe(enUS.errors[NOT_PUBLISHED_MESSAGE_CODE]);
  });

  it('should tell the pt-BR user that the plan was never published', () => {
    expect(ptBR.errors[NOT_PUBLISHED_MESSAGE_CODE]).toMatch(/publicad/i);
  });

  it('should tell the en-US user that the plan was never published', () => {
    expect(enUS.errors[NOT_PUBLISHED_MESSAGE_CODE]).toMatch(/publish/i);
  });
});
