import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/student-invite-service.js', () => ({
  inviteStudent: vi.fn(),
}));

import { inviteStudent } from '../../src/services/student-invite-service.js';
import { AppError } from '../../src/errors/app-error.js';
import { StudentInviteMessageCode } from '../../src/constants/student-invite.js';
import { IMPORT_TEXT_FIELD_MAX_LENGTH, ImportSkipReason } from '../../src/constants/imported-student.js';
import { importStudents, inviteImportedStudents } from '../../src/services/imported-student-service.js';

const TRAINER_ID = 'trainer-1';
const SOURCE = 'primecoaching';
const ROW_ID = '11111111-1111-4111-8111-111111111111';
const INVITE_ID = '99999999-9999-4999-8999-999999999999';

// Prisma double for importStudents: nothing known to the trainer; createManyAndReturn echoes its data.
function buildImportPrisma() {
  return {
    trainerStudent: { findMany: vi.fn(async () => []) },
    studentInvite: { findMany: vi.fn(async () => []) },
    importedStudent: {
      findMany: vi.fn(async () => []),
      createManyAndReturn: vi.fn(async ({ data }) => data.map((row, index) => ({
        id: `row-${index}`,
        status: 'not_invited',
        inviteId: null,
        inviteError: null,
        invitedAt: null,
        createdAt: new Date('2026-12-17T10:00:00.000Z'),
        ...row,
      }))),
    },
  };
}

describe('importStudents robustness', () => {
  it('skips rows with an invalid email with reason invalid and imports the rest', async () => {
    const prisma = buildImportPrisma();

    const { imported, skipped } = await importStudents(prisma, {
      trainerId: TRAINER_ID,
      source: SOURCE,
      students: [{ email: 'not-an-email' }, { email: ' Good@Example.com ' }, { email: 'a@b' }],
    });

    expect(imported.map((row) => row.email)).toEqual(['good@example.com']);
    expect(skipped).toEqual([
      { email: 'not-an-email', reason: ImportSkipReason.INVALID },
      { email: 'a@b', reason: ImportSkipReason.INVALID },
    ]);
    const queriedEmails = prisma.importedStudent.findMany.mock.calls[0][0].where.email.in;
    expect(queriedEmails).toEqual(['good@example.com']);
  });

  it('truncates text fields longer than the max length instead of rejecting', async () => {
    const prisma = buildImportPrisma();
    const longText = 'x'.repeat(IMPORT_TEXT_FIELD_MAX_LENGTH + 50);

    const { imported } = await importStudents(prisma, {
      trainerId: TRAINER_ID,
      source: SOURCE,
      students: [{ email: 'long@example.com', fullName: longText, plan: longText, status: longText }],
    });

    expect(imported[0].fullName).toHaveLength(IMPORT_TEXT_FIELD_MAX_LENGTH);
    expect(imported[0].plan).toHaveLength(IMPORT_TEXT_FIELD_MAX_LENGTH);
    expect(imported[0].externalStatus).toHaveLength(IMPORT_TEXT_FIELD_MAX_LENGTH);
  });
});

describe('inviteImportedStudents on an already invited row', () => {
  let prisma;
  let row;

  beforeEach(() => {
    row = { id: ROW_ID, trainerId: TRAINER_ID, email: 'ok@example.com', status: 'invited', inviteId: INVITE_ID, inviteError: null };
    prisma = {
      importedStudent: {
        findMany: vi.fn(async () => [row]),
        update: vi.fn(async ({ data }) => Object.assign(row, data)),
      },
    };
  });

  it('keeps status invited and its inviteId when refused as already linked, and reports the failure', async () => {
    inviteStudent.mockRejectedValueOnce(
      new AppError({ httpStatus: 409, error: 'STUDENT_ALREADY_LINKED', messageCode: StudentInviteMessageCode.ALREADY_LINKED, message: 'Already linked' }),
    );

    const { results } = await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: 'user-1', ids: [ROW_ID] });

    expect(results).toEqual([{ id: ROW_ID, outcome: 'failed', messageCode: StudentInviteMessageCode.ALREADY_LINKED }]);
    expect(row).toMatchObject({ status: 'invited', inviteId: INVITE_ID });
  });

  it('keeps status invited and its inviteId on any other refusal', async () => {
    inviteStudent.mockRejectedValueOnce(new AppError({ httpStatus: 403, error: 'X', messageCode: 'plan.studentCapExceeded', message: 'cap' }));

    const { results } = await inviteImportedStudents(prisma, { trainerId: TRAINER_ID, trainerUserId: 'user-1', ids: [ROW_ID] });

    expect(results[0]).toMatchObject({ outcome: 'failed', messageCode: 'plan.studentCapExceeded' });
    expect(row).toMatchObject({ status: 'invited', inviteId: INVITE_ID });
  });
});
