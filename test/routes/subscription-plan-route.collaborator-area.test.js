import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { subscriptionPlanRoutes } from '../../api/routes/subscription-plan-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FINANCE } = CollaboratorArea;
const FINANCE_AREA = areaTag(FINANCE);

const EXPECTED_TAGS = {
  'POST /trainer/subscription-plans': FINANCE_AREA,
  'GET /trainer/subscription-plans': FINANCE_AREA,
  'GET /trainer/subscription-plans/:id': FINANCE_AREA,
  'PATCH /trainer/subscription-plans/:id': FINANCE_AREA,
  'POST /trainer/subscription-plans/:id/archive': FINANCE_AREA,
  'POST /trainer/subscription-plans/:id/unarchive': FINANCE_AREA,
};

describe('subscription-plan-route: collaborator area of each trainer route (finance)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(subscriptionPlanRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
