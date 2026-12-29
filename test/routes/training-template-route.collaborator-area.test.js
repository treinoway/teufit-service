import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainingTemplateRoutes } from '../../api/routes/training-template-route.js';
import { CollaboratorArea, CollaboratorActivityVerb } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag, pickerTag } from '../helpers/collaborator-route-tags.js';

const { LIBRARY } = CollaboratorArea;
const LIBRARY_AREA = areaTag(LIBRARY);

const EXPECTED_TAGS = {
  'POST /trainer/training-templates': LIBRARY_AREA,
  'GET /trainer/training-templates': pickerTag(LIBRARY),
  'POST /trainer/training-templates/batch-delete': areaTag(LIBRARY, { collaboratorVerb: CollaboratorActivityVerb.DELETE }),
  'GET /trainer/training-templates/public': pickerTag(LIBRARY),
  'GET /trainer/training-templates/:id': pickerTag(LIBRARY),
  'PATCH /trainer/training-templates/:id': LIBRARY_AREA,
  'POST /trainer/training-templates/:templateId/exercises': LIBRARY_AREA,
  'POST /trainer/training-templates/:templateId/exercises/from-template': LIBRARY_AREA,
  'DELETE /trainer/training-templates/:templateId/exercises/:exerciseId': LIBRARY_AREA,
  'PATCH /trainer/training-templates/:templateId/exercises/:exerciseId': LIBRARY_AREA,
  'POST /trainer/training-templates/:templateId/supersets': LIBRARY_AREA,
  'PATCH /trainer/training-templates/:templateId/supersets/:groupId': LIBRARY_AREA,
  'DELETE /trainer/training-templates/:templateId/supersets/:groupId': LIBRARY_AREA,
  'DELETE /trainer/training-templates/:id': LIBRARY_AREA,
};

describe('training-template-route: collaborator area of each trainer route (library, reads also open to students: edit, batch delete logged as delete)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainingTemplateRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
