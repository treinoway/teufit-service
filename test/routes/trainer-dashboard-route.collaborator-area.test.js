import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainerDashboardRoutes } from '../../api/routes/trainer-dashboard-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'GET /trainer/dashboard': STUDENTS_AREA,
};

describe('trainer-dashboard-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainerDashboardRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
