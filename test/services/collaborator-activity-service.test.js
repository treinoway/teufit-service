import { describe, it, expect } from 'vitest';
import { listCollaboratorActivity } from '../../src/services/collaborator-activity-service.js';
import {
  CollaboratorArea,
  CollaboratorMessageCode,
  CollaboratorActivityKind,
  CollaboratorActivityVerb,
  CollaboratorActivityEvent,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT,
  COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX,
} from '../../src/constants/collaborator.js';
import {
  NOW,
  MINUTE_MS,
  OWNER_USER_ID,
  OWNER_TRAINER_ID,
  OTHER_OWNER_USER_ID,
  COLLABORATOR_USER_ID,
  STUDENT_ID,
  STUDENT_NAME,
  UNKNOWN_ID,
  collaborationRow,
  seedCollaboratorWorld,
} from '../helpers/collaborator-fixtures.js';

const { ACTION, MEMBERSHIP } = CollaboratorActivityKind;
const { CREATE, UPDATE, DELETE } = CollaboratorActivityVerb;
const PT_BR = 'pt-BR';
const EN_US = 'en-US';
const ITEM_KEYS = ['actionLabel', 'area', 'createdAt', 'event', 'id', 'kind', 'statusCode', 'studentId', 'studentName', 'verb'].sort();

// Builds an action activity row of the collaboration at `minutesAgo`.
function actionRow(collaborationId, minutesAgo, overrides = {}) {
  return {
    collaborationId,
    ownerTrainerId: OWNER_TRAINER_ID,
    actorUserId: COLLABORATOR_USER_ID,
    kind: ACTION,
    area: CollaboratorArea.STUDENTS,
    verb: CREATE,
    routePattern: '/trainer/students',
    params: {},
    studentId: null,
    statusCode: 201,
    event: null,
    createdAt: new Date(NOW.getTime() - minutesAgo * MINUTE_MS),
    ...overrides,
  };
}

// Seeds one active collaboration (plus another one of the same owner) and the given activity rows built from its id.
function seedWithActivity(buildRows) {
  const world = seedCollaboratorWorld({
    collaborations: [collaborationRow(), collaborationRow({ email: 'outra@example.com', collaboratorUserId: UNKNOWN_ID })],
  });
  const [main, other] = world.rows('trainerCollaboration');
  for (const row of buildRows(main.id, other.id)) world.insert('collaboratorActivity', row);
  return { world, collaborationId: main.id, otherCollaborationId: other.id };
}

describe('collaborator-activity-service: listCollaboratorActivity', () => {
  const list = (world, args) => listCollaboratorActivity(world.prisma, { ownerUserId: OWNER_USER_ID, language: PT_BR, ...args });

  it('should list the activity of the collaboration newest first, never the one of another collaboration', async () => {
    const { world, collaborationId } = seedWithActivity((id, otherId) => [
      actionRow(id, 30),
      actionRow(id, 10),
      actionRow(otherId, 5),
      actionRow(id, 20),
    ]);

    const { items } = await list(world, { collaborationId });

    expect(items.map((item) => new Date(item.createdAt).getTime())).toEqual([10, 20, 30].map((minutes) => NOW.getTime() - minutes * MINUTE_MS));
  });

  it('should answer each item as { id, kind, event, area, verb, statusCode, actionLabel, studentId, studentName, createdAt }', async () => {
    const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1, { studentId: STUDENT_ID, verb: UPDATE, statusCode: 200 })]);

    const { items } = await list(world, { collaborationId });

    expect(Object.keys(items[0]).sort()).toEqual(ITEM_KEYS);
    expect(items[0]).toMatchObject({ kind: ACTION, event: null, area: CollaboratorArea.STUDENTS, verb: UPDATE, statusCode: 200, studentId: STUDENT_ID });
  });

  it("should resolve the student's name at read time", async () => {
    const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1, { studentId: STUDENT_ID })]);
    world.insert('trainerStudent', { trainerId: OWNER_TRAINER_ID, studentId: STUDENT_ID });

    const { items } = await list(world, { collaborationId });

    expect(items[0].studentName).toBe(STUDENT_NAME);
  });

  it('should answer a null studentName when the action names no student', async () => {
    const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1)]);

    const { items } = await list(world, { collaborationId });

    expect(items[0]).toMatchObject({ studentId: null, studentName: null });
  });

  describe('actionLabel (pt-BR)', () => {
    it.each([
      ['a successful update in students', { area: CollaboratorArea.STUDENTS, verb: UPDATE, statusCode: 200 }, 'Alterou · Alunos'],
      ['a successful delete in the library', { area: CollaboratorArea.LIBRARY, verb: DELETE, statusCode: 204 }, 'Excluiu · Biblioteca'],
      ['a denied write in finance', { area: CollaboratorArea.FINANCE, verb: UPDATE, statusCode: 403 }, 'Tentou alterar sem permissão · Financeiro'],
      ['the accepted membership event', { kind: MEMBERSHIP, area: null, verb: null, statusCode: null, routePattern: null, params: null, event: CollaboratorActivityEvent.ACCEPTED }, 'Aceitou o convite'],
    ])('should label %s as "%s"', async (_label, overrides, expected) => {
      const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1, overrides)]);

      const { items } = await list(world, { collaborationId });

      expect(items[0].actionLabel).toBe(expected);
    });

    it.each(Object.values(CollaboratorActivityEvent))('should label the %s membership event', async (event) => {
      const { world, collaborationId } = seedWithActivity((id) => [
        actionRow(id, 1, { kind: MEMBERSHIP, area: null, verb: null, statusCode: null, routePattern: null, params: null, event }),
      ]);

      const { items } = await list(world, { collaborationId });

      expect(items[0].actionLabel).toEqual(expect.any(String));
      expect(items[0].actionLabel.trim()).not.toBe('');
    });
  });

  it('should translate the label to en-US when asked', async () => {
    const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1, { verb: UPDATE, statusCode: 200 })]);

    const { items } = await list(world, { collaborationId, language: EN_US });

    expect(items[0].actionLabel).toEqual(expect.any(String));
    expect(items[0].actionLabel).not.toBe('Alterou · Alunos');
  });

  describe('cursor pagination', () => {
    const TOTAL = COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT + 5;

    it('should answer 20 items by default with a cursor to the next page', async () => {
      const { world, collaborationId } = seedWithActivity((id) => Array.from({ length: TOTAL }, (_unused, index) => actionRow(id, index + 1)));

      const page = await list(world, { collaborationId });

      expect(page.items).toHaveLength(COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT);
      expect(page.nextCursor).toEqual(expect.any(String));
    });

    it('should continue from the cursor without repeating or skipping items, ending with a null cursor', async () => {
      const { world, collaborationId } = seedWithActivity((id) => Array.from({ length: TOTAL }, (_unused, index) => actionRow(id, index + 1)));

      const first = await list(world, { collaborationId });
      const second = await list(world, { collaborationId, cursor: first.nextCursor });

      const allIds = world.rows('collaboratorActivity', { collaborationId }).map((row) => row.id).sort();
      expect([...first.items, ...second.items].map((item) => item.id).sort()).toEqual(allIds);
      expect(second.items).toHaveLength(TOTAL - COLLABORATOR_ACTIVITY_PAGE_SIZE_DEFAULT);
      expect(second.nextCursor).toBeNull();
    });

    it('should honour a smaller limit', async () => {
      const { world, collaborationId } = seedWithActivity((id) => Array.from({ length: 3 }, (_unused, index) => actionRow(id, index + 1)));

      const page = await list(world, { collaborationId, limit: 2 });

      expect(page.items).toHaveLength(2);
      expect(page.nextCursor).toEqual(expect.any(String));
    });

    it('should never answer more than 50 items', async () => {
      const { world, collaborationId } = seedWithActivity((id) =>
        Array.from({ length: COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX + 10 }, (_unused, index) => actionRow(id, index + 1)),
      );

      const page = await list(world, { collaborationId, limit: COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX + 50 });

      expect(page.items).toHaveLength(COLLABORATOR_ACTIVITY_PAGE_SIZE_MAX);
    });
  });

  it("should answer 404 collaborator.notFound to another owner asking for this collaboration's activity", async () => {
    const { world, collaborationId } = seedWithActivity((id) => [actionRow(id, 1)]);

    await expect(list(world, { collaborationId, ownerUserId: OTHER_OWNER_USER_ID })).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: CollaboratorMessageCode.NOT_FOUND,
    });
  });

  it('should answer 404 collaborator.notFound for an unknown collaboration', async () => {
    const { world } = seedWithActivity(() => []);

    await expect(list(world, { collaborationId: UNKNOWN_ID })).rejects.toMatchObject({
      httpStatus: 404,
      messageCode: CollaboratorMessageCode.NOT_FOUND,
    });
  });
});
