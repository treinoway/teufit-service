import { describe, it, expect } from 'vitest';
import { assertCanUseCollaborators, buildPlatformPlanForMe } from '../../src/services/platform-plan-service.js';
import { PLATFORM_PLAN_TIERS } from '../../src/constants/platform-plan.js';
import { CollaboratorMessageCode, COLLABORATOR_CAP } from '../../src/constants/collaborator.js';
import { seedCollaboratorWorld, OWNER_TRAINER_ID } from '../helpers/collaborator-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const COLLABORATOR_TIERS = [DIAMOND, BETA];
const OTHER_TIERS = [FREE, STARTER, PRO, PLATINUM];
const FORBIDDEN = 403;

describe('platform-plan-service: collaborators gate', () => {
  describe('assertCanUseCollaborators', () => {
    it.each(COLLABORATOR_TIERS)('should let a %s trainer manage collaborators', async (tier) => {
      const { prisma } = seedCollaboratorWorld({ ownerTier: tier });

      await expect(assertCanUseCollaborators(prisma, OWNER_TRAINER_ID)).resolves.toBeUndefined();
    });

    it.each(OTHER_TIERS)('should refuse a %s trainer with 403 collaborator.planRequired', async (tier) => {
      const { prisma } = seedCollaboratorWorld({ ownerTier: tier });

      await expect(assertCanUseCollaborators(prisma, OWNER_TRAINER_ID)).rejects.toMatchObject({
        httpStatus: FORBIDDEN,
        messageCode: CollaboratorMessageCode.PLAN_REQUIRED,
      });
    });

    it('should refuse a trainer without any subscription (FREE) with 403 collaborator.planRequired', async () => {
      const { prisma } = seedCollaboratorWorld({ ownerTier: null });

      await expect(assertCanUseCollaborators(prisma, OWNER_TRAINER_ID)).rejects.toMatchObject({
        httpStatus: FORBIDDEN,
        messageCode: CollaboratorMessageCode.PLAN_REQUIRED,
      });
    });
  });

  describe('buildPlatformPlanForMe (/me platformPlan.limits.collaboratorCap)', () => {
    it.each(COLLABORATOR_TIERS)('should answer collaboratorCap 5 on %s', async (tier) => {
      const { prisma } = seedCollaboratorWorld({ ownerTier: tier });

      const platformPlan = await buildPlatformPlanForMe(prisma, OWNER_TRAINER_ID);

      expect(platformPlan.limits.collaboratorCap).toBe(COLLABORATOR_CAP);
    });

    it.each(OTHER_TIERS)('should answer collaboratorCap 0 on %s', async (tier) => {
      const { prisma } = seedCollaboratorWorld({ ownerTier: tier });

      const platformPlan = await buildPlatformPlanForMe(prisma, OWNER_TRAINER_ID);

      expect(platformPlan.limits.collaboratorCap).toBe(0);
    });
  });
});
