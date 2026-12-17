import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { anamnesisRoutes } from '../../api/routes/anamnesis-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { ANAMNESES } = CollaboratorArea;
const ANAMNESES_AREA = areaTag(ANAMNESES);

const EXPECTED_TAGS = {
  'POST /trainer/anamneses': ANAMNESES_AREA,
  'GET /trainer/anamneses': ANAMNESES_AREA,
  'GET /trainer/anamneses/:anamnesisId': ANAMNESES_AREA,
  'PATCH /trainer/anamneses/:anamnesisId': ANAMNESES_AREA,
  'DELETE /trainer/anamneses/:anamnesisId': ANAMNESES_AREA,
  'POST /trainer/anamneses/:anamnesisId/sections': ANAMNESES_AREA,
  'PATCH /trainer/anamneses/:anamnesisId/sections/reorder': ANAMNESES_AREA,
  'PATCH /trainer/anamneses/:anamnesisId/sections/:sectionId': ANAMNESES_AREA,
  'DELETE /trainer/anamneses/:anamnesisId/sections/:sectionId': ANAMNESES_AREA,
  'POST /trainer/anamneses/:anamnesisId/sections/:sectionId/questions': ANAMNESES_AREA,
  'PATCH /trainer/anamneses/:anamnesisId/sections/:sectionId/questions/:questionId': ANAMNESES_AREA,
  'DELETE /trainer/anamneses/:anamnesisId/sections/:sectionId/questions/:questionId': ANAMNESES_AREA,
  'POST /trainer/students/:studentId/anamneses': ANAMNESES_AREA,
  'GET /trainer/students/:studentId/anamneses': ANAMNESES_AREA,
  'DELETE /trainer/students/:studentId/anamneses/:anamnesisId': ANAMNESES_AREA,
  'POST /trainer/anamneses/:anamnesisId/fork': ANAMNESES_AREA,
  'POST /trainer/anamneses/:anamnesisId/copy': ANAMNESES_AREA,
  'GET /trainer/students/:studentId/anamneses/:anamnesisId/response': ANAMNESES_AREA,
  'GET /trainer/students/:studentId/anamneses/:anamnesisId/fill': ANAMNESES_AREA,
  'PATCH /trainer/students/:studentId/anamneses/:anamnesisId/response/draft': ANAMNESES_AREA,
  'POST /trainer/students/:studentId/anamneses/:anamnesisId/response': ANAMNESES_AREA,
};

describe('anamnesis-route: collaborator area of each trainer route (anamneses, student anamneses included)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(anamnesisRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
