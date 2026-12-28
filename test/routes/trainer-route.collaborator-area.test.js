import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainerRoutes } from '../../api/routes/trainer-route.js';
import { CollaboratorArea, COLLABORATOR_NEVER_DELEGABLE_ROUTES } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);
const NEVER_DELEGABLE = {};
const TRAINER_PROFILE_URL = '/trainer';

const EXPECTED_TAGS = {
  'GET /trainer': NEVER_DELEGABLE,
  'PATCH /trainer': NEVER_DELEGABLE,
  'GET /trainer/students': STUDENTS_AREA,
  'GET /trainer/students/search': STUDENTS_AREA,
  'GET /trainer/students/:studentId': STUDENTS_AREA,
  'DELETE /trainer/students/:studentId': STUDENTS_AREA,
};

describe('trainer-route: collaborator area of each trainer route (students for the student list, /trainer itself never delegable)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainerRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });

  it("should list the owner's own profile (/trainer) as never delegable", () => {
    expect(COLLABORATOR_NEVER_DELEGABLE_ROUTES).toContain(TRAINER_PROFILE_URL);
  });
});
