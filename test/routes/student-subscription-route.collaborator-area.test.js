import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { studentSubscriptionRoutes } from '../../api/routes/student-subscription-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FINANCE } = CollaboratorArea;
const FINANCE_AREA = areaTag(FINANCE);

const EXPECTED_TAGS = {
  'POST /trainer/students/:studentId/subscriptions': FINANCE_AREA,
  'GET /trainer/students/:studentId/subscriptions': FINANCE_AREA,
  'GET /trainer/students/:studentId/subscriptions/active': FINANCE_AREA,
  'GET /trainer/subscriptions': FINANCE_AREA,
  'GET /trainer/subscriptions/:id': FINANCE_AREA,
  'POST /trainer/subscriptions/:id/cancel': FINANCE_AREA,
};

describe('student-subscription-route: collaborator area of each trainer route (finance, student subscriptions included)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(studentSubscriptionRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
