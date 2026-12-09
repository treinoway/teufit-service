import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

const MIGRATE_STEP = /^(npx )?prisma migrate deploy$/;
const ANAMNESIS_SEED_STEP = /^node prisma\/seed\.js$/;
const FOOD_SEED_STEP = /^(node prisma\/seeds\/food-seed\.js|npm run seed:foods)$/;
const FOOD_SEED_SCRIPT = 'node prisma/seeds/food-seed.js';
const DEPLOY_SCRIPT_COMMAND = 'npm run deploy:railway';

// Reads a JSON file from the repository root.
function readRepoJson(relativePath) {
  return JSON.parse(readFileSync(new URL(`../../${relativePath}`, import.meta.url), 'utf8'));
}

// Splits a shell command chained with && into its trimmed steps.
function chainedSteps(command) {
  return String(command ?? '')
    .split('&&')
    .map((step) => step.trim());
}

// Index of the first step matching a pattern (-1 when absent).
function stepIndex(steps, pattern) {
  return steps.findIndex((step) => pattern.test(step));
}

describe('food seed deploy wiring (prisma/seeds/food-seed.js)', () => {
  describe('railway.prod.json', () => {
    const steps = chainedSteps(readRepoJson('railway.prod.json').deploy.preDeployCommand);

    it('should run the migrations and then the food seed, chained with &&', () => {
      const migrateAt = stepIndex(steps, MIGRATE_STEP);
      const foodSeedAt = steps.indexOf(FOOD_SEED_SCRIPT);

      expect(migrateAt).toBeGreaterThanOrEqual(0);
      expect(foodSeedAt).toBeGreaterThan(migrateAt);
    });
  });

  describe('railway.staging.json', () => {
    it('should run the deploy:railway script in the preDeploy', () => {
      const steps = chainedSteps(readRepoJson('railway.staging.json').deploy.preDeployCommand);

      expect(steps).toContain(DEPLOY_SCRIPT_COMMAND);
    });
  });

  describe('package.json', () => {
    const { scripts } = readRepoJson('package.json');

    it('should expose seed:foods running the food seed file', () => {
      expect(scripts['seed:foods']).toBe(FOOD_SEED_SCRIPT);
    });

    it('should run migrate, then the anamnesis seed, then the food seed in deploy:railway', () => {
      const steps = chainedSteps(scripts['deploy:railway']);
      const migrateAt = stepIndex(steps, MIGRATE_STEP);
      const anamnesisSeedAt = stepIndex(steps, ANAMNESIS_SEED_STEP);
      const foodSeedAt = stepIndex(steps, FOOD_SEED_STEP);

      expect(migrateAt).toBe(0);
      expect(anamnesisSeedAt).toBeGreaterThan(migrateAt);
      expect(foodSeedAt).toBeGreaterThan(anamnesisSeedAt);
    });
  });
});
