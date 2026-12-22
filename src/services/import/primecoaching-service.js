import { AppError } from '../../errors/app-error.js';
import { IMPORT_SHEET_MAX_STUDENT_ROWS, ImportErrorCode, ImportMessageCode } from '../../constants/imported-student.js';

const BAD_REQUEST = 400;
const SHEET_MAX_ROWS = IMPORT_SHEET_MAX_STUDENT_ROWS + 1;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
// why: Excel serial day 0 is 1899-12-30 for every date after Feb 1900 (Lotus 1900 leap-year bug).
const EXCEL_EPOCH_UTC_MS = Date.UTC(1899, 11, 30);

const Column = Object.freeze({
  EMAIL: 'E-mail',
  PLAN: 'Plano contratado',
  EXPIRATION_DATE: 'Data de vencimento',
  DAYS_REMAINING: 'Dias restantes',
  ANAMNESIS: 'Anamnese',
  PHOTOS: 'Fotos',
  TRAINING: 'Treino',
  DIET: 'Dieta',
  CARDIO: 'Cardio',
});

// why: PrimeCoaching renamed these columns; the current export says 'Nome' and 'Status do plano', older files the first name of each list.
const ColumnAliases = Object.freeze({
  FULL_NAME: Object.freeze(['Nome completo', 'Nome']),
  STATUS: Object.freeze(['Status', 'Status do plano']),
});

// why: the current export writes 'N/A' as the expiration date of a plan without one.
const NOT_AVAILABLE_TEXT = 'n/a';

/**
 * Splits a full name into firstName (first word) and lastName (every other word), nulls when there is no name.
 *
 * @param {unknown} fullName
 * @returns {{ firstName: string|null, lastName: string|null }}
 */
export function splitFullName(fullName) {
  if (typeof fullName !== 'string' || !fullName.trim()) {
    return { firstName: null, lastName: null };
  }

  const parts = fullName.trim().split(/\s+/);
  return { firstName: parts[0], lastName: parts.length > 1 ? parts.slice(1).join(' ') : null };
}

// Throws 400 import.primecoaching.formatChanged with the given fallback message.
function throwFormatChanged(message) {
  throw new AppError({
    httpStatus: BAD_REQUEST,
    error: ImportErrorCode.FORMAT_CHANGED,
    messageCode: ImportMessageCode.PRIMECOACHING_FORMAT_CHANGED,
    message,
  });
}

// Cell value as trimmed text, null when empty.
function toText(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

// Loads the workbook, reading only the header plus the student row limit; an unreadable file is formatChanged.
function readWorkbook(xlsx, buffer) {
  try {
    return xlsx.read(buffer, { type: 'buffer', sheetRows: SHEET_MAX_ROWS });
  } catch {
    return throwFormatChanged('The uploaded file could not be read as a spreadsheet');
  }
}

// True when the sheet had rows past the sheetRows limit (SheetJS keeps the full range in !fullref).
function isSheetTruncated(xlsx, sheet) {
  if (!sheet['!fullref'] || !sheet['!ref']) return false;
  return xlsx.utils.decode_range(sheet['!fullref']).e.r > xlsx.utils.decode_range(sheet['!ref']).e.r;
}

// Throws when the header row has neither the name nor the email column of the PrimeCoaching export.
function assertPrimeCoachingHeader(xlsx, sheet) {
  const [headerRow = []] = xlsx.utils.sheet_to_json(sheet, { header: 1 });
  const header = headerRow.map(toText);
  const hasNameColumn = ColumnAliases.FULL_NAME.some((name) => header.includes(name));
  if (!hasNameColumn && !header.includes(Column.EMAIL)) {
    throwFormatChanged('The uploaded file does not match the expected PrimeCoaching export format');
  }
}

// Reads the rows of the first sheet, loading the spreadsheet library only now.
async function readFirstSheetRows(buffer) {
  // why: SheetJS costs several MB of heap; the service runs with a 320 MB heap, so it loads only when an import is parsed.
  const xlsx = await import('xlsx');
  const workbook = readWorkbook(xlsx, buffer);
  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) throwFormatChanged('The uploaded file contains no sheets');
  const sheet = workbook.Sheets[firstSheetName];
  assertPrimeCoachingHeader(xlsx, sheet);
  return { rows: xlsx.utils.sheet_to_json(sheet), truncated: isSheetTruncated(xlsx, sheet) };
}

// First non-empty cell among the given column names, as trimmed text.
function readAliasedText(row, columnNames) {
  for (const columnName of columnNames) {
    const text = toText(row[columnName]);
    if (text !== null) return text;
  }
  return null;
}

// Date cell (an Excel serial day number, timezone-free) as 'dd/mm/yyyy'; 'N/A' as null; any other value as trimmed text.
function toDateText(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    const text = toText(value);
    return text?.toLowerCase() === NOT_AVAILABLE_TEXT ? null : text;
  }
  const date = new Date(EXCEL_EPOCH_UTC_MS + Math.floor(value) * MS_PER_DAY);
  const day = String(date.getUTCDate()).padStart(2, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${day}/${month}/${date.getUTCFullYear()}`;
}

// Cell value as a finite number, null when empty or not numeric.
function toNumber(value) {
  const number = typeof value === 'number' ? value : Number.parseFloat(value);
  return Number.isFinite(number) ? number : null;
}

// Maps one sheet row to a preview student.
function mapRowToStudent(row) {
  const fullName = readAliasedText(row, ColumnAliases.FULL_NAME);
  const email = toText(row[Column.EMAIL])?.toLowerCase() ?? null;

  return {
    fullName,
    ...splitFullName(fullName),
    email,
    plan: toText(row[Column.PLAN]),
    status: readAliasedText(row, ColumnAliases.STATUS),
    expirationDate: toDateText(row[Column.EXPIRATION_DATE]),
    daysRemaining: toNumber(row[Column.DAYS_REMAINING]),
    anamnesis: toText(row[Column.ANAMNESIS]),
    photos: toText(row[Column.PHOTOS]),
    training: toText(row[Column.TRAINING]),
    diet: toText(row[Column.DIET]),
    cardio: toText(row[Column.CARDIO]),
    duplicateEmail: false,
  };
}

// Flags every student whose email appears more than once in the file.
function markDuplicateEmails(students) {
  const countByEmail = new Map();
  for (const { email } of students) {
    if (email) countByEmail.set(email, (countByEmail.get(email) ?? 0) + 1);
  }
  return students.map((student) => ({
    ...student,
    duplicateEmail: Boolean(student.email) && countByEmail.get(student.email) > 1,
  }));
}

// Counts rows, rows with and without email, and distinct duplicated emails; `truncated` only when rows past the limit were left out.
function buildSummary(allStudents, studentsWithEmail, truncated) {
  const duplicatedEmails = new Set(studentsWithEmail.filter((student) => student.duplicateEmail).map((student) => student.email));
  return {
    total: allStudents.length,
    withEmail: studentsWithEmail.length,
    withoutEmail: allStudents.length - studentsWithEmail.length,
    duplicateEmails: duplicatedEmails.size,
    ...(truncated ? { truncated: true } : {}),
  };
}

/**
 * Parses a PrimeCoaching export (at most IMPORT_SHEET_MAX_STUDENT_ROWS rows, else summary.truncated) into preview students and a summary.
 *
 * @param {Buffer} buffer
 * @returns {Promise<{ students: object[], summary: { total: number, withEmail: number, withoutEmail: number, duplicateEmails: number, truncated?: true } }>}
 * @throws {AppError} 400 import.primecoaching.formatChanged
 */
export async function parseStudentsFromXlsx(buffer) {
  const { rows, truncated } = await readFirstSheetRows(buffer);

  const allStudents = markDuplicateEmails(rows.map(mapRowToStudent));
  const students = allStudents.filter((student) => student.email);

  return { students, summary: buildSummary(allStudents, students, truncated) };
}
