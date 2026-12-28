import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { exerciseVideoRoutes } from '../../api/routes/exercise-video-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { LIBRARY } = CollaboratorArea;
const LIBRARY_AREA = areaTag(LIBRARY);

const EXPECTED_TAGS = {
  'POST /trainer/exercise-videos/upload-url': LIBRARY_AREA,
};

describe('exercise-video-route: collaborator area of each trainer route (library)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(exerciseVideoRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
