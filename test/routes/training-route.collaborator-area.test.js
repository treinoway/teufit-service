import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainingRoutes } from '../../api/routes/training-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'POST /trainer/protocols/:protocolId/trainings': STUDENTS_AREA,
  'GET /trainer/protocols/:protocolId/trainings': STUDENTS_AREA,
  'GET /trainer/trainings/:id': STUDENTS_AREA,
  'PATCH /trainer/trainings/:id': STUDENTS_AREA,
  'DELETE /trainer/trainings/:id': STUDENTS_AREA,
  'POST /trainer/trainings/from-template': STUDENTS_AREA,
};

describe('training-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainingRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
