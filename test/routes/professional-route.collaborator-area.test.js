import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { professionalRoutes } from '../../api/routes/professional-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FINANCE } = CollaboratorArea;
const FINANCE_AREA = areaTag(FINANCE);

const EXPECTED_TAGS = {
  'POST /professional/subscription-plans': FINANCE_AREA,
  'GET /professional/subscription-plans': FINANCE_AREA,
  'GET /professional/subscription-plans/:id': FINANCE_AREA,
  'PATCH /professional/subscription-plans/:id': FINANCE_AREA,
  'POST /professional/subscription-plans/:id/archive': FINANCE_AREA,
  'POST /professional/subscription-plans/:id/unarchive': FINANCE_AREA,
  'POST /professional/students/:studentId/subscriptions': FINANCE_AREA,
  'GET /professional/students/:studentId/subscriptions': FINANCE_AREA,
  'GET /professional/students/:studentId/subscriptions/active': FINANCE_AREA,
  'GET /professional/subscriptions': FINANCE_AREA,
  'GET /professional/subscriptions/:id': FINANCE_AREA,
  'POST /professional/subscriptions/:id/cancel': FINANCE_AREA,
  'POST /professional/subscriptions/:subscriptionId/payments': FINANCE_AREA,
  'GET /professional/subscriptions/:subscriptionId/payments': FINANCE_AREA,
  'PATCH /professional/payments/:id': FINANCE_AREA,
  'POST /professional/payments/:id/mark-paid': FINANCE_AREA,
  'POST /professional/payments/:id/mark-pending': FINANCE_AREA,
  'DELETE /professional/payments/:id': FINANCE_AREA,
  'POST /professional/payments/:id/void': FINANCE_AREA,
  'GET /professional/students/:studentId/payments': FINANCE_AREA,
  'GET /professional/finance/overview': FINANCE_AREA,
  'GET /professional/finance/summary': FINANCE_AREA,
};

describe('professional-route: collaborator area of each trainer route (finance, resolved to the owner)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(professionalRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
