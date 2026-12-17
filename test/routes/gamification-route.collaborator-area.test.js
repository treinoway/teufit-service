import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { gamificationRoutes } from '../../api/routes/gamification-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { CHALLENGES } = CollaboratorArea;
const CHALLENGES_AREA = areaTag(CHALLENGES);

const EXPECTED_TAGS = {
  'PUT /trainer/gamification/config': CHALLENGES_AREA,
  'GET /trainer/gamification/config': CHALLENGES_AREA,
  'GET /trainer/students/:studentId/points': CHALLENGES_AREA,
  'POST /trainer/challenges/:challengeId/students/:studentId/bonus': CHALLENGES_AREA,
  'GET /trainer/ranking': CHALLENGES_AREA,
};

describe('gamification-route: collaborator area of each trainer route (challenges, student points included)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(gamificationRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
