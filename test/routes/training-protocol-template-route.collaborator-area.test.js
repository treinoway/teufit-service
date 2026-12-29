import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainingProtocolTemplateRoutes } from '../../api/routes/training-protocol-template-route.js';
import { CollaboratorArea, CollaboratorActivityVerb } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag, pickerTag } from '../helpers/collaborator-route-tags.js';

const { LIBRARY } = CollaboratorArea;
const LIBRARY_AREA = areaTag(LIBRARY);

const EXPECTED_TAGS = {
  'POST /trainer/protocol-templates': LIBRARY_AREA,
  'GET /trainer/protocol-templates': pickerTag(LIBRARY),
  'POST /trainer/protocol-templates/batch-delete': areaTag(LIBRARY, { collaboratorVerb: CollaboratorActivityVerb.DELETE }),
  'GET /trainer/protocol-templates/:id': pickerTag(LIBRARY),
  'PATCH /trainer/protocol-templates/:id': LIBRARY_AREA,
  'DELETE /trainer/protocol-templates/:id': LIBRARY_AREA,
};

describe('training-protocol-template-route: collaborator area of each trainer route (library, reads also open to students: edit, batch delete logged as delete)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainingProtocolTemplateRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
