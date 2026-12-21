import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/student-invite-service.js', () => ({
  inviteStudent: vi.fn(),
}));

import { inviteStudent } from '../../src/services/student-invite-service.js';
import { AppError } from '../../src/errors/app-error.js';
import { PLATFORM_PLAN_ERRORS } from '../../src/constants/platform-plan.js';
import { StudentInviteMessageCode } from '../../src/constants/student-invite.js';
import { inviteImportedStudents } from '../../src/services/imported-student-service.js';

const TRAINER_ID = 'trainer-1';
const TRAINER_USER_ID = 'trainer-user-1';
const OTHER_TRAINER_ID = 'trainer-2';
const STATUS_INVITED = 'invited';
const STATUS_FAILED = 'failed';
const STATUS_NOT_INVITED = 'not_invited';
const OUTCOME_INVITED = 'invited';
const OUTCOME_FAILED = 'failed';
const NOT_FOUND_MESSAGE_CODE = 'resource.notFound';

const ROW_OK = '11111111-1111-4111-8111-111111111111';
const ROW_CAPPED = '22222222-2222-4222-8222-222222222222';
const ROW_LATE = '33333333-3333-4333-8333-333333333333';
const ROW_OTHER_TRAINER = '44444444-4444-4444-8444-444444444444';
const ROW_UNKNOWN = '55555555-5555-4555-8555-555555555555';

// Builds an ImportedStudent row as Prisma would return it.
function importedRow(id, email, trainerId = TRAINER_ID) {
  return {
    id,
    trainerId,
    email,
    fullName: null,
    firstName: null,
    lastName: null,
    plan: null,
    externalStatus: null,
    expirationDate: null,
    source: 'primecoaching',
    status: STATUS_NOT_INVITED,
    inviteId: null,
    inviteError: null,
    invitedAt: null,
    createdAt: new Date('2026-12-17T10:00:00.000Z'),
    updatedAt: new Date('2026-12-17T10:00:00.000Z'),
  };
}

// True when a Prisma `where` matches the row on the fields it filters by (id, id.in, trainerId).
function matchesWhere(row, where = {}) {
  if (where.trainerId !== undefined && where.trainerId !== row.trainerId) return false;
  if (typeof where.id === 'string' && where.id !== row.id) return false;
  if (where.id?.in && !where.id.in.includes(row.id)) return false;
  return true;
}

// In-memory Prisma double for the importedStudent delegate.
function buildPrisma(rows) {
  const store = new Map(rows.map((row) => [row.id, { ...row }]));
  const findMatching = (where) => [...store.values()].filter((row) => matchesWhere(row, where));
  const applyUpdate = ({ where, data }) => {
    const matched = findMatching(where);
    for (const row of matched) store.set(row.id, { ...row, ...data });
    return matched;
  };
  const importedStudent = {
    findMany: vi.fn(async ({ where } = {}) => findMatching(where)),
    findFirst: vi.fn(async ({ where } = {}) => findMatching(where)[0] ?? null),
    findUnique: vi.fn(async ({ where } = {}) => findMatching(where)[0] ?? null),
    update: vi.fn(async (args) => applyUpdate(args)[0]),
    updateMany: vi.fn(async (args) => ({ count: applyUpdate(args).length })),
  };
  return { prisma: { importedStudent, $transaction: vi.fn(async (fn) => fn({ importedStudent })) }, store };
}

// Builds the AppError the plan cap check throws.
function studentCapError() {
  const { code, messageCode, status } = PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED;
  return new AppError({ httpStatus: status, error: code, messageCode, message: 'Student cap exceeded' });
}

describe('inviteImportedStudents (C7)', () => {
  let prisma;
  let store;

  beforeEach(() => {
    ({ prisma, store } = buildPrisma([
      importedRow(ROW_OK, 'ok@example.com'),
      importedRow(ROW_CAPPED, 'capped@example.com'),
      importedRow(ROW_LATE, 'late@example.com'),
      importedRow(ROW_OTHER_TRAINER, 'other@example.com', OTHER_TRAINER_ID),
    ]));
    inviteStudent.mockImplementation(async (_prisma, { email }) => {
      if (email === 'capped@example.com') throw studentCapError();
      return { outcome: 'invited', invite: { id: `invite-for-${email}`, email, status: 'pending' } };
    });
  });

  it('C7 sends each owned imported student through inviteStudent with the trainer and the row email', async () => {
    await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: TRAINER_USER_ID, ids: [ROW_OK] });

    expect(inviteStudent).toHaveBeenCalledTimes(1);
    expect(inviteStudent.mock.calls[0][1]).toMatchObject({
      trainerId: TRAINER_ID,
      trainerUserId: TRAINER_USER_ID,
      email: 'ok@example.com',
    });
  });

  it('C7 returns one result per id and keeps going after a refusal', async () => {
    const { results } = await inviteImportedStudents(prisma, {
      trainerId: TRAINER_ID,
      trainerUserId: TRAINER_USER_ID,
      ids: [ROW_CAPPED, ROW_OK, ROW_LATE],
    });

    expect(results).toHaveLength(3);
    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ROW_CAPPED, outcome: OUTCOME_FAILED, messageCode: PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode }),
        expect.objectContaining({ id: ROW_OK, outcome: OUTCOME_INVITED }),
        expect.objectContaining({ id: ROW_LATE, outcome: OUTCOME_INVITED }),
      ]),
    );
    expect(inviteStudent).toHaveBeenCalledTimes(3);
  });

  it('C7 stores invited status, the invite id and the invite time on success', async () => {
    await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: TRAINER_USER_ID, ids: [ROW_OK] });

    const row = store.get(ROW_OK);
    expect(row.status).toBe(STATUS_INVITED);
    expect(row.inviteId).toBe('invite-for-ok@example.com');
    expect(row.invitedAt).toBeInstanceOf(Date);
    expect(row.inviteError).toBeNull();
  });

  it('C7 stores failed status with the refusal messageCode', async () => {
    await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: TRAINER_USER_ID, ids: [ROW_CAPPED] });

    const row = store.get(ROW_CAPPED);
    expect(row.status).toBe(STATUS_FAILED);
    expect(row.inviteError).toBe(PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode);
    expect(row.inviteId).toBeNull();
  });

  it('C7 records the already-linked refusal code too', async () => {
    inviteStudent.mockRejectedValueOnce(
      new AppError({ httpStatus: 409, error: 'STUDENT_ALREADY_LINKED', messageCode: StudentInviteMessageCode.ALREADY_LINKED, message: 'Already linked' }),
    );

    const { results } = await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: TRAINER_USER_ID, ids: [ROW_OK] });

    expect(results).toEqual([expect.objectContaining({ id: ROW_OK, outcome: OUTCOME_FAILED, messageCode: StudentInviteMessageCode.ALREADY_LINKED })]);
    expect(store.get(ROW_OK).inviteError).toBe(StudentInviteMessageCode.ALREADY_LINKED);
  });

  it('C7 reports resource.notFound for unknown ids and ids of another trainer without inviting them', async () => {
    const { results } = await inviteImportedStudents(prisma, {
      trainerId: TRAINER_ID,
      trainerUserId: TRAINER_USER_ID,
      ids: [ROW_UNKNOWN, ROW_OTHER_TRAINER],
    });

    expect(results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ROW_UNKNOWN, outcome: OUTCOME_FAILED, messageCode: NOT_FOUND_MESSAGE_CODE }),
        expect.objectContaining({ id: ROW_OTHER_TRAINER, outcome: OUTCOME_FAILED, messageCode: NOT_FOUND_MESSAGE_CODE }),
      ]),
    );
    expect(inviteStudent).not.toHaveBeenCalled();
    expect(store.get(ROW_OTHER_TRAINER).status).toBe(STATUS_NOT_INVITED);
  });

  it('C7 omits messageCode on invited results', async () => {
    const { results } = await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: TRAINER_USER_ID, ids: [ROW_OK] });

    expect(results[0].messageCode ?? null).toBeNull();
  });
});
