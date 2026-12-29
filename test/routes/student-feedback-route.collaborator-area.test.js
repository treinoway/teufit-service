import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: {} }));

import { studentFeedbackRoutes } from '../../api/routes/student-feedback-route.js';
import { CollaboratorArea } from '../../src/constants/collaborator.js';
import { captureCollaboratorTagTable, areaTag } from '../helpers/collaborator-route-tags.js';

const { FEEDBACKS } = CollaboratorArea;
const FEEDBACKS_AREA = areaTag(FEEDBACKS);

const EXPECTED_TAGS = {
  'GET /trainer/student-feedbacks': FEEDBACKS_AREA,
  'GET /trainer/student-feedbacks/unread-count': FEEDBACKS_AREA,
  'GET /trainer/student-feedbacks/config': FEEDBACKS_AREA,
  'PUT /trainer/student-feedbacks/config': FEEDBACKS_AREA,
  'PATCH /trainer/student-feedbacks/:id/read': FEEDBACKS_AREA,
  'PUT /trainer/student-feedbacks/:id/reply': FEEDBACKS_AREA,
  'GET /trainer/students/:studentId/feedbacks': FEEDBACKS_AREA,
  'POST /trainer/students/:studentId/feedbacks': FEEDBACKS_AREA,
  'GET /trainer/student-feedbacks/templates': FEEDBACKS_AREA,
  'POST /trainer/student-feedbacks/templates': FEEDBACKS_AREA,
  'GET /trainer/student-feedbacks/templates/:id': FEEDBACKS_AREA,
  'POST /trainer/student-feedbacks/templates/:id/duplicate': FEEDBACKS_AREA,
  'PUT /trainer/student-feedbacks/templates/:id': FEEDBACKS_AREA,
  'DELETE /trainer/student-feedbacks/templates/:id': FEEDBACKS_AREA,
  'GET /trainer/student-feedbacks/milestone-templates': FEEDBACKS_AREA,
  'PUT /trainer/student-feedbacks/milestone-templates': FEEDBACKS_AREA,
};

describe('student-feedback-route: collaborator area of each trainer route (feedbacks, student feedbacks included)', () => {
  let table;

  beforeAll(async () => {
    table = await captureCollaboratorTagTable(studentFeedbackRoutes);
  });

  it('should tag every trainer route with the area, level, alsoAllowedBy and verb of the epic table', () => {
    expect(table).toEqual(EXPECTED_TAGS);
  });
});
