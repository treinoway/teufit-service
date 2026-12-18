import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { exerciseTemplateRoutes } from '../../api/routes/exercise-template-route.js';
import { CollaboratorArea, CollaboratorActivityVerb } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag, pickerTag } from '../helpers/collaborator-route-tags.js';

const { LIBRARY } = CollaboratorArea;
const LIBRARY_AREA = areaTag(LIBRARY);

const EXPECTED_TAGS = {
  'POST /trainer/exercise-templates': LIBRARY_AREA,
  'GET /trainer/exercise-templates': pickerTag(LIBRARY),
  'POST /trainer/exercise-templates/batch-delete': areaTag(LIBRARY, { collaboratorVerb: CollaboratorActivityVerb.DELETE }),
  'GET /trainer/exercise-templates/public': pickerTag(LIBRARY),
  'GET /trainer/exercise-templates/:id': pickerTag(LIBRARY),
  'PATCH /trainer/exercise-templates/:id': LIBRARY_AREA,
  'DELETE /trainer/exercise-templates/:id': LIBRARY_AREA,
};

describe('exercise-template-route: collaborator area of each trainer route (library, reads also open to students: edit, batch delete logged as delete)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(exerciseTemplateRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
