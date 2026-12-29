import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { studentDashboardRoutes } from '../../api/routes/student-dashboard-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'GET /trainer/students/:studentId/dashboard/summary': STUDENTS_AREA,
  'GET /trainer/students/:studentId/dashboard/recent-sessions': STUDENTS_AREA,
  'GET /trainer/students/:studentId/dashboard/exercise-progression': STUDENTS_AREA,
  'GET /trainer/students/:studentId/dashboard/exercise-progression/:exerciseId': STUDENTS_AREA,
  'GET /trainer/students/:studentId/dashboard/daily-activity': STUDENTS_AREA,
};

describe('student-dashboard-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(studentDashboardRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
