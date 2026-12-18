import { describe, it, expect, vi, afterEach } from 'vitest';
import * as XLSX from 'xlsx';

const SERVICE_PATH = '../../src/services/import/primecoaching-service.js';
const FORMAT_CHANGED_ERROR = 'IMPORT_FORMAT_CHANGED';
const FORMAT_CHANGED_MESSAGE_CODE = 'import.primecoaching.formatChanged';
const BAD_REQUEST = 400;

const PRIMECOACHING_HEADER = [
  'Nome completo',
  'E-mail',
  'Plano contratado',
  'Status',
  'Data de vencimento',
  'Dias restantes',
  'Anamnese',
  'Fotos',
  'Treino',
  'Dieta',
  'Cardio',
];

// Builds an in-memory .xlsx buffer with the PrimeCoaching header and the given rows.
function buildPrimeCoachingXlsx(rows) {
  const sheetRows = rows.map((row) => Object.fromEntries(PRIMECOACHING_HEADER.map((column) => [column, row[column] ?? ''])));
  return buildXlsx(sheetRows, PRIMECOACHING_HEADER);
}

// Builds an in-memory .xlsx buffer from JSON rows with an explicit header order.
function buildXlsx(rows, header) {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.json_to_sheet(rows, { header });
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

// Loads a fresh copy of the parser module.
async function loadService() {
  vi.resetModules();
  return import(SERVICE_PATH);
}

afterEach(() => {
  vi.doUnmock('xlsx');
  vi.resetModules();
});

describe('splitFullName (C2)', () => {
  it('C2 splits a two-part name into firstName and lastName', async () => {
    const { splitFullName } = await loadService();
    expect(splitFullName('Nicolle Costa')).toEqual({ firstName: 'Nicolle', lastName: 'Costa' });
  });

  it('C2 keeps every word after the first as lastName', async () => {
    const { splitFullName } = await loadService();
    expect(splitFullName('Maria Clara de Souza')).toEqual({ firstName: 'Maria', lastName: 'Clara de Souza' });
  });

  it('C2 returns a null lastName for a single-word name', async () => {
    const { splitFullName } = await loadService();
    expect(splitFullName('Madonna')).toEqual({ firstName: 'Madonna', lastName: null });
  });

  it('C2 returns nulls for null, empty, whitespace-only and non-string input', async () => {
    const { splitFullName } = await loadService();
    const empty = { firstName: null, lastName: null };
    expect(splitFullName(null)).toEqual(empty);
    expect(splitFullName('')).toEqual(empty);
    expect(splitFullName('   ')).toEqual(empty);
    expect(splitFullName(42)).toEqual(empty);
  });

  it('C2 trims surrounding whitespace', async () => {
    const { splitFullName } = await loadService();
    expect(splitFullName('  João Silva  ')).toEqual({ firstName: 'João', lastName: 'Silva' });
  });
});

describe('parseStudentsFromXlsx (C2, C4)', () => {
  const nicolleRow = {
    'Nome completo': 'Nicolle Costa',
    'E-mail': 'nicolle@example.com',
    'Plano contratado': 'Semestral',
    Status: 'Entregue',
    'Data de vencimento': '01/10/2026',
    'Dias restantes': '190.0',
    Anamnese: 'Enviado',
    Fotos: 'Enviado',
    Treino: 'Prescrito',
    Dieta: 'Prescrito',
    Cardio: 'Prescrito',
  };

  it('C2 returns a promise (the parser is async)', async () => {
    const { parseStudentsFromXlsx } = await loadService();
    const result = parseStudentsFromXlsx(buildPrimeCoachingXlsx([nicolleRow]));
    expect(result).toBeInstanceOf(Promise);
    await result;
  });

  it('C2 maps every PrimeCoaching column of a row to the preview student', async () => {
    const { parseStudentsFromXlsx } = await loadService();

    const { students } = await parseStudentsFromXlsx(buildPrimeCoachingXlsx([nicolleRow]));

    expect(students).toEqual([
      {
        fullName: 'Nicolle Costa',
        firstName: 'Nicolle',
        lastName: 'Costa',
        email: 'nicolle@example.com',
        plan: 'Semestral',
        status: 'Entregue',
        expirationDate: '01/10/2026',
        daysRemaining: 190,
        anamnesis: 'Enviado',
        photos: 'Enviado',
        training: 'Prescrito',
        diet: 'Prescrito',
        cardio: 'Prescrito',
        duplicateEmail: false,
      },
    ]);
  });

  it('C2 returns the summary counts', async () => {
    const { parseStudentsFromXlsx } = await loadService();
    const rows = [
      nicolleRow,
      { 'Nome completo': 'Carlos Silva', 'E-mail': 'carlos@example.com' },
      { 'Nome completo': 'Sem Email', 'E-mail': '' },
    ];

    const { summary } = await parseStudentsFromXlsx(buildPrimeCoachingXlsx(rows));

    expect(summary).toEqual({ total: 3, withEmail: 2, withoutEmail: 1, duplicateEmails: 0 });
  });

  it('C2 lowercases and trims emails', async () => {
    const { parseStudentsFromXlsx } = await loadService();

    const { students } = await parseStudentsFromXlsx(
      buildPrimeCoachingXlsx([{ 'Nome completo': 'Test User', 'E-mail': '  UPPER@EXAMPLE.COM  ' }]),
    );

    expect(students[0].email).toBe('upper@example.com');
  });

  it('C2 leaves rows without email out of students but counts them in the summary', async () => {
    const { parseStudentsFromXlsx } = await loadService();
    const rows = [
      { 'Nome completo': 'Has Email', 'E-mail': 'has@example.com' },
      { 'Nome completo': 'No Email', 'E-mail': '' },
    ];

    const { students, summary } = await parseStudentsFromXlsx(buildPrimeCoachingXlsx(rows));

    expect(students.map((student) => student.email)).toEqual(['has@example.com']);
    expect(summary).toMatchObject({ total: 2, withEmail: 1, withoutEmail: 1 });
  });

  it('C2 flags every row that shares an email inside the file and counts distinct duplicated emails', async () => {
    const { parseStudentsFromXlsx } = await loadService();
    const rows = [
      { 'Nome completo': 'Alice', 'E-mail': 'dupe@example.com' },
      { 'Nome completo': 'Bob', 'E-mail': 'DUPE@example.com' },
      { 'Nome completo': 'Carol', 'E-mail': 'carol@example.com' },
    ];

    const { students, summary } = await parseStudentsFromXlsx(buildPrimeCoachingXlsx(rows));

    expect(students.map((student) => student.duplicateEmail)).toEqual([true, true, false]);
    expect(summary.duplicateEmails).toBe(1);
  });

  it('C2 returns an empty list for a sheet with only the header', async () => {
    const { parseStudentsFromXlsx } = await loadService();

    const result = await parseStudentsFromXlsx(buildPrimeCoachingXlsx([]));

    expect(result).toEqual({
      students: [],
      summary: { total: 0, withEmail: 0, withoutEmail: 0, duplicateEmails: 0 },
    });
  });

  it('C4 rejects with IMPORT_FORMAT_CHANGED when neither "Nome completo" nor "E-mail" is present', async () => {
    const { parseStudentsFromXlsx } = await loadService();
    const buffer = buildXlsx([{ 'Col A': 'foo', 'Col B': 'bar' }], ['Col A', 'Col B']);

    await expect(parseStudentsFromXlsx(buffer)).rejects.toMatchObject({
      error: FORMAT_CHANGED_ERROR,
      messageCode: FORMAT_CHANGED_MESSAGE_CODE,
      httpStatus: BAD_REQUEST,
    });
  });
});

describe('lazy spreadsheet library (C9)', () => {
  it('C9 does not load xlsx when the service module is imported', async () => {
    const actualXlsx = await vi.importActual('xlsx');
    const xlsxFactory = vi.fn(() => ({ ...actualXlsx, default: actualXlsx.default ?? actualXlsx }));
    vi.resetModules();
    vi.doMock('xlsx', xlsxFactory);

    await import(SERVICE_PATH);

    expect(xlsxFactory).not.toHaveBeenCalled();
  });

  it('C9 loads xlsx only when parseStudentsFromXlsx is awaited', async () => {
    const actualXlsx = await vi.importActual('xlsx');
    const buffer = buildPrimeCoachingXlsx([{ 'Nome completo': 'Ana Lima', 'E-mail': 'ana@example.com' }]);
    const xlsxFactory = vi.fn(() => ({ ...actualXlsx, default: actualXlsx.default ?? actualXlsx }));
    vi.resetModules();
    vi.doMock('xlsx', xlsxFactory);

    const { parseStudentsFromXlsx } = await import(SERVICE_PATH);
    expect(xlsxFactory).not.toHaveBeenCalled();

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(xlsxFactory).toHaveBeenCalledTimes(1);
    expect(students[0].email).toBe('ana@example.com');
  });
});
