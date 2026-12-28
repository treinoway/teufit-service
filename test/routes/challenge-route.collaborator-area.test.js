import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { challengeRoutes } from '../../api/routes/challenge-route.js';
import { CollaboratorArea, CollaboratorLevel } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { CHALLENGES } = CollaboratorArea;
const CHALLENGES_AREA = areaTag(CHALLENGES);

const EXPECTED_TAGS = {
  'POST /trainer/challenges': CHALLENGES_AREA,
  'GET /trainer/challenges': CHALLENGES_AREA,
  'GET /trainer/challenges/:id': CHALLENGES_AREA,
  'PATCH /trainer/challenges/:id': CHALLENGES_AREA,
  'POST /trainer/challenges/:id/cancel': CHALLENGES_AREA,
  'DELETE /trainer/challenges/:id': CHALLENGES_AREA,
  'POST /trainer/challenges/:id/close': CHALLENGES_AREA,
  'GET /trainer/challenges/:id/consistency': CHALLENGES_AREA,
  'GET /trainer/challenges/:id/summary': CHALLENGES_AREA,
  'POST /trainer/challenges/:id/summary/seen': areaTag(CHALLENGES, { collaboratorLevel: CollaboratorLevel.VIEW }),
  'POST /trainer/challenges/:id/congratulations': CHALLENGES_AREA,
  'GET /trainer/challenges/:id/ranking': CHALLENGES_AREA,
  'GET /trainer/challenges/:id/participants': CHALLENGES_AREA,
  'POST /trainer/challenges/:id/participants': CHALLENGES_AREA,
  'DELETE /trainer/challenges/:id/participants/:studentId': CHALLENGES_AREA,
  'POST /trainer/challenges/preview-participants': areaTag(CHALLENGES, { collaboratorLevel: CollaboratorLevel.VIEW }),
};

describe('challenge-route: collaborator area of each trainer route (challenges, participant preview and summary seen are reads (view))', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(challengeRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
