import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainingProtocolRoutes } from '../../api/routes/training-protocol-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'POST /trainer/protocols': STUDENTS_AREA,
  'POST /trainer/protocols/with-trainings': STUDENTS_AREA,
  'GET /trainer/protocols': STUDENTS_AREA,
  'GET /trainer/protocols/:id': STUDENTS_AREA,
  'PATCH /trainer/protocols/:id': STUDENTS_AREA,
  'DELETE /trainer/protocols/:id': STUDENTS_AREA,
  'POST /trainer/protocols/import-from-template': STUDENTS_AREA,
};

describe('training-protocol-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainingProtocolRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
