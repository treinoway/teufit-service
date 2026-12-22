import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { subscriptionPaymentRoutes } from '../../api/routes/subscription-payment-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FINANCE } = CollaboratorArea;
const FINANCE_AREA = areaTag(FINANCE);

const EXPECTED_TAGS = {
  'POST /trainer/subscriptions/:subscriptionId/payments': FINANCE_AREA,
  'GET /trainer/subscriptions/:subscriptionId/payments': FINANCE_AREA,
  'PATCH /trainer/payments/:id': FINANCE_AREA,
  'POST /trainer/payments/:id/mark-paid': FINANCE_AREA,
  'POST /trainer/payments/:id/mark-pending': FINANCE_AREA,
  'DELETE /trainer/payments/:id': FINANCE_AREA,
  'POST /trainer/payments/:id/void': FINANCE_AREA,
  'GET /trainer/students/:studentId/payments': FINANCE_AREA,
};

describe('subscription-payment-route: collaborator area of each trainer route (finance, student payments included)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(subscriptionPaymentRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
