import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { trainerFinanceRoutes } from '../../api/routes/trainer-finance-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FINANCE } = CollaboratorArea;
const FINANCE_AREA = areaTag(FINANCE);

const EXPECTED_TAGS = {
  'GET /trainer/finance/overview': FINANCE_AREA,
};

describe('trainer-finance-route: collaborator area of each trainer route (finance)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(trainerFinanceRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
