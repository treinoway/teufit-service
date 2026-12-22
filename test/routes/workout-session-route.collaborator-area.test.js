import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { workoutSessionRoutes } from '../../api/routes/workout-session-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'GET /trainer/students/:studentId/workout-sessions': STUDENTS_AREA,
  'GET /trainer/students/:studentId/workout-sessions/:sessionId': STUDENTS_AREA,
};

describe('workout-session-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(workoutSessionRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
