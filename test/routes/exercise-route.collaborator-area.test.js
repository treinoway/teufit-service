import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { exerciseRoutes } from '../../api/routes/exercise-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'POST /trainer/trainings/:trainingId/exercises': STUDENTS_AREA,
  'POST /trainer/exercises/from-template': STUDENTS_AREA,
  'GET /trainer/trainings/:trainingId/exercises': STUDENTS_AREA,
  'GET /trainer/exercises/:id': STUDENTS_AREA,
  'PATCH /trainer/exercises/:id': STUDENTS_AREA,
  'DELETE /trainer/exercises/:id': STUDENTS_AREA,
  'POST /trainer/exercises/:id/substitutes': STUDENTS_AREA,
  'PATCH /trainer/exercises/:id/substitutes/order': STUDENTS_AREA,
  'PATCH /trainer/trainings/:trainingId/supersets/:groupId/order': STUDENTS_AREA,
  'POST /trainer/trainings/:trainingId/supersets': STUDENTS_AREA,
  'PATCH /trainer/trainings/:trainingId/supersets/:groupId': STUDENTS_AREA,
  'DELETE /trainer/trainings/:trainingId/supersets/:groupId': STUDENTS_AREA,
  'PATCH /trainer/trainings/:trainingId/exercises/order': STUDENTS_AREA,
};

describe('exercise-route: collaborator area of each trainer route (students (exercises of a student routine))', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(exerciseRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
