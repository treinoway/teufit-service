import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { advancedTechniqueRoutes } from '../../api/routes/advanced-technique-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag, pickerTag } from '../helpers/collaborator-route-tags.js';

const { LIBRARY } = CollaboratorArea;
const LIBRARY_AREA = areaTag(LIBRARY);

const EXPECTED_TAGS = {
  'GET /trainer/advanced-techniques': pickerTag(LIBRARY),
  'POST /trainer/advanced-techniques': LIBRARY_AREA,
  'GET /trainer/advanced-techniques/:id': pickerTag(LIBRARY),
  'PATCH /trainer/advanced-techniques/:id': LIBRARY_AREA,
  'DELETE /trainer/advanced-techniques/:id': LIBRARY_AREA,
};

describe('advanced-technique-route: collaborator area of each trainer route (library, reads also open to students: edit (pickers))', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(advancedTechniqueRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
