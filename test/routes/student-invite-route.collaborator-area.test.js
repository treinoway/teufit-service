import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { studentInviteRoutes } from '../../api/routes/student-invite-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { STUDENTS } = CollaboratorArea;
const STUDENTS_AREA = areaTag(STUDENTS);

const EXPECTED_TAGS = {
  'POST /trainer/student-invites': STUDENTS_AREA,
  'POST /trainer/students': STUDENTS_AREA,
  'GET /trainer/student-invites': STUDENTS_AREA,
  'POST /trainer/student-invites/:id/resend': STUDENTS_AREA,
  'DELETE /trainer/student-invites/:id': STUDENTS_AREA,
};

describe('student-invite-route: collaborator area of each trainer route (students)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(studentInviteRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
