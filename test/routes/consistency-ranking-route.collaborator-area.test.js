import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { consistencyRankingRoutes } from '../../api/routes/consistency-ranking-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { CHALLENGES } = CollaboratorArea;
const CHALLENGES_AREA = areaTag(CHALLENGES);

const EXPECTED_TAGS = {
  'GET /trainer/consistency-ranking/standings': CHALLENGES_AREA,
  'GET /trainer/consistency-ranking/students/:studentId': CHALLENGES_AREA,
  'POST /trainer/consistency-ranking/students/:studentId/contacts': CHALLENGES_AREA,
  'PUT /trainer/consistency-ranking/students/:studentId/targets': CHALLENGES_AREA,
  'GET /trainer/consistency-ranking/history': CHALLENGES_AREA,
  'GET /trainer/consistency-ranking/seasons': CHALLENGES_AREA,
  'GET /trainer/consistency-ranking/config': CHALLENGES_AREA,
  'PUT /trainer/consistency-ranking/config': CHALLENGES_AREA,
  'POST /trainer/consistency-ranking/pauses': CHALLENGES_AREA,
  'DELETE /trainer/consistency-ranking/pauses': CHALLENGES_AREA,
  'POST /trainer/consistency-ranking/seasons/current/close': CHALLENGES_AREA,
};

describe('consistency-ranking-route: collaborator area of each trainer route (challenges)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(consistencyRankingRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
