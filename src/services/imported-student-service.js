import { AppError, NotFoundAppError } from '../errors/app-error.js';
import { formatDateOnly, parseDateOnlyAsUtc } from '../helpers/date-helpers.js';
import { StudentInviteStatus } from '../constants/student-invite.js';
import {
  ExistingStudentReason,
  IMPORT_TEXT_FIELD_MAX_LENGTH,
  ImportSkipReason,
  ImportedStudentInviteOutcome,
  ImportedStudentStatus,
} from '../constants/imported-student.js';
import { inviteStudent } from './student-invite-service.js';
import { parseStudentsFromXlsx } from './import/primecoaching-service.js';

const NOT_FOUND_MESSAGE_CODE = 'resource.notFound';
const INTERNAL_ERROR_MESSAGE_CODE = 'internal.serverError';
const BRAZILIAN_DATE_PATTERN = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Lowercased, trimmed email.
function normalizeEmail(email) {
  return String(email).trim().toLowerCase();
}

// Text field trimmed, null when absent or blank.
function optionalText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

// Text field trimmed and cut to the stored max length, null when absent or blank.
function storedText(value) {
  return optionalText(value)?.slice(0, IMPORT_TEXT_FIELD_MAX_LENGTH) ?? null;
}

/**
 * Parses an expiration date given as 'dd/mm/yyyy' (as the export has it) or 'YYYY-MM-DD'; null when absent or not a real date.
 *
 * @param {string|null|undefined} value
 * @returns {Date|null}
 */
export function parseExpirationDate(value) {
  const text = optionalText(value);
  if (!text) return null;
  const brazilian = BRAZILIAN_DATE_PATTERN.exec(text);
  const isoText = brazilian ? `${brazilian[3]}-${brazilian[2]}-${brazilian[1]}` : text;
  if (!ISO_DATE_PATTERN.test(isoText)) return null;
  const date = parseDateOnlyAsUtc(isoText);
  return formatDateOnly(date) === isoText ? date : null;
}

// Lowercased emails of the students linked to the trainer, among the given ones.
async function findLinkedEmails(prisma, { trainerId, emails }) {
  const links = await prisma.trainerStudent.findMany({
    where: { trainerId, student: { email: { in: emails, mode: 'insensitive' } } },
    select: { student: { select: { email: true } } },
  });
  return links.map((link) => link.student.email.toLowerCase());
}

// Emails with a live pending invite of the trainer, among the given ones.
async function findInvitedEmails(prisma, { trainerId, emails }) {
  const invites = await prisma.studentInvite.findMany({
    where: { trainerId, email: { in: emails }, status: StudentInviteStatus.PENDING, expiresAt: { gte: new Date() } },
    select: { email: true },
  });
  return invites.map((invite) => invite.email);
}

// Emails already in the trainer's imported list, among the given ones.
async function findImportedEmails(prisma, { trainerId, emails }) {
  const rows = await prisma.importedStudent.findMany({ where: { trainerId, email: { in: emails } }, select: { email: true } });
  return rows.map((row) => row.email);
}

/**
 * Maps each given (normalized) email the trainer already has to why: linked, then pending invite, then imported.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, emails: string[] }} params
 * @returns {Promise<Map<string, 'linked'|'invited'|'imported'>>}
 */
export async function findExistingReasonsByEmail(prisma, { trainerId, emails }) {
  const reasonByEmail = new Map();
  if (emails.length === 0) return reasonByEmail;

  const [linked, invited, imported] = await Promise.all([
    findLinkedEmails(prisma, { trainerId, emails }),
    findInvitedEmails(prisma, { trainerId, emails }),
    findImportedEmails(prisma, { trainerId, emails }),
  ]);
  const byPriority = [
    [ExistingStudentReason.IMPORTED, imported],
    [ExistingStudentReason.INVITED, invited],
    [ExistingStudentReason.LINKED, linked],
  ];
  for (const [reason, reasonEmails] of byPriority) {
    for (const email of reasonEmails) reasonByEmail.set(email, reason);
  }
  return reasonByEmail;
}

/**
 * Parses a PrimeCoaching export and marks in `existing` each student the trainer already has; saves nothing.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, buffer: Buffer }} params
 * @throws {AppError} 400 import.primecoaching.formatChanged
 */
export async function previewPrimeCoachingImport(prisma, { trainerId, buffer }) {
  const { students, summary } = await parseStudentsFromXlsx(buffer);
  const emails = [...new Set(students.map((student) => student.email))];
  const reasonByEmail = await findExistingReasonsByEmail(prisma, { trainerId, emails });

  return {
    students: students.map((student) => ({ ...student, existing: reasonByEmail.get(student.email) ?? null })),
    summary,
  };
}

/**
 * ImportedStudent as the API returns it (date-only expirationDate).
 *
 * @param {object} row - Prisma ImportedStudent
 */
export function serializeImportedStudent(row) {
  return {
    id: row.id,
    email: row.email,
    fullName: row.fullName,
    firstName: row.firstName,
    lastName: row.lastName,
    plan: row.plan,
    externalStatus: row.externalStatus,
    expirationDate: formatDateOnly(row.expirationDate),
    source: row.source,
    status: row.status,
    inviteId: row.inviteId,
    inviteError: row.inviteError,
    invitedAt: row.invitedAt,
    createdAt: row.createdAt,
  };
}

// Normalizes the request students and keeps the first one of each email.
function dedupeByEmail(students) {
  const byEmail = new Map();
  for (const student of students) {
    const email = normalizeEmail(student.email);
    if (!byEmail.has(email)) byEmail.set(email, { ...student, email });
  }
  return [...byEmail.values()];
}

// Prisma create data of one imported student.
function toCreateData({ trainerId, source }, student) {
  return {
    trainerId,
    source,
    email: student.email,
    fullName: storedText(student.fullName),
    firstName: storedText(student.firstName),
    lastName: storedText(student.lastName),
    plan: storedText(student.plan),
    externalStatus: storedText(student.status),
    expirationDate: parseExpirationDate(student.expirationDate),
  };
}

// Inserts the new rows (a concurrent import of the same email is skipped by the unique index) and returns them in request order.
async function insertImportedStudents(prisma, { trainerId, source, students }) {
  if (students.length === 0) return [];
  const created = await prisma.importedStudent.createManyAndReturn({
    data: students.map((student) => toCreateData({ trainerId, source }, student)),
    skipDuplicates: true,
  });
  const createdByEmail = new Map(created.map((row) => [row.email, row]));
  return students.map((student) => createdByEmail.get(student.email)).filter(Boolean);
}

/**
 * Saves new emails as imported students (not_invited, texts cut to 200 chars); invalid or already-known emails come back in `skipped`.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, source: string, students: object[] }} params
 * @returns {Promise<{ imported: object[], skipped: { email: string, reason: string }[] }>}
 */
export async function importStudents(prisma, { trainerId, source, students }) {
  const uniqueStudents = dedupeByEmail(students);
  const validStudents = uniqueStudents.filter((student) => EMAIL_ADDRESS_PATTERN.test(student.email));
  const reasonByEmail = await findExistingReasonsByEmail(prisma, {
    trainerId,
    emails: validStudents.map((student) => student.email),
  });
  for (const { email } of uniqueStudents) {
    if (!EMAIL_ADDRESS_PATTERN.test(email)) reasonByEmail.set(email, ImportSkipReason.INVALID);
  }
  const newStudents = validStudents.filter((student) => !reasonByEmail.has(student.email));

  const created = await insertImportedStudents(prisma, { trainerId, source, students: newStudents });
  const createdEmails = new Set(created.map((row) => row.email));
  const skipped = uniqueStudents
    .filter((student) => !createdEmails.has(student.email))
    .map(({ email }) => ({ email, reason: reasonByEmail.get(email) ?? ExistingStudentReason.IMPORTED }));

  return { imported: created.map(serializeImportedStudent), skipped };
}

/**
 * Lists the trainer's imported students, newest first.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string }} params
 */
export async function listImportedStudents(prisma, { trainerId }) {
  const rows = await prisma.importedStudent.findMany({
    where: { trainerId },
    orderBy: [{ createdAt: 'desc' }, { email: 'asc' }],
  });
  return { items: rows.map(serializeImportedStudent) };
}

// Stores the sent invite on the row.
async function markInvited(prisma, row, invite) {
  await prisma.importedStudent.update({
    where: { id: row.id },
    data: { status: ImportedStudentStatus.INVITED, inviteId: invite.id, inviteError: null, invitedAt: new Date() },
  });
}

// Stores the refusal messageCode on the row; an already-invited row keeps its status and invite on any refusal.
async function markFailed(prisma, row, messageCode) {
  if (row.status === ImportedStudentStatus.INVITED) return;
  await prisma.importedStudent.update({
    where: { id: row.id },
    data: { status: ImportedStudentStatus.FAILED, inviteId: null, inviteError: messageCode },
  });
}

// messageCode of an invite refusal; unexpected errors are logged and reported as internal.
function refusalMessageCode(error) {
  if (error instanceof AppError) return error.messageCode;
  console.error('Unexpected error inviting an imported student', error);
  return INTERNAL_ERROR_MESSAGE_CODE;
}

// Invites one owned imported student and records the outcome on the row.
async function inviteOne(prisma, { trainerId, trainerUserId, row }) {
  try {
    const { invite } = await inviteStudent(prisma, { trainerId, trainerUserId, email: row.email });
    await markInvited(prisma, row, invite);
    return { id: row.id, outcome: ImportedStudentInviteOutcome.INVITED };
  } catch (error) {
    const messageCode = refusalMessageCode(error);
    await markFailed(prisma, row, messageCode);
    return { id: row.id, outcome: ImportedStudentInviteOutcome.FAILED, messageCode };
  }
}

/**
 * Invites each imported student through inviteStudent (same caps), one at a time; a refusal marks the row failed and the next id goes on.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, trainerUserId: string, ids: string[] }} params
 * @returns {Promise<{ results: { id: string, outcome: 'invited'|'failed', messageCode?: string }[] }>}
 */
export async function inviteImportedStudents(prisma, { trainerId, trainerUserId, ids }) {
  const uniqueIds = [...new Set(ids)];
  const rows = await prisma.importedStudent.findMany({ where: { trainerId, id: { in: uniqueIds } } });
  const rowById = new Map(rows.map((row) => [row.id, row]));

  const results = [];
  for (const id of uniqueIds) {
    const row = rowById.get(id);
    results.push(
      row
        ? await inviteOne(prisma, { trainerId, trainerUserId, row })
        : { id, outcome: ImportedStudentInviteOutcome.FAILED, messageCode: NOT_FOUND_MESSAGE_CODE },
    );
  }
  return { results };
}

/**
 * Removes one of the trainer's imported students.
 *
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {{ trainerId: string, id: string }} params
 * @throws {NotFoundAppError} 404 resource.notFound when the row is not the trainer's
 */
export async function removeImportedStudent(prisma, { trainerId, id }) {
  const { count } = await prisma.importedStudent.deleteMany({ where: { id, trainerId } });
  if (count === 0) {
    throw new NotFoundAppError({ message: 'Imported student not found' });
  }
}
