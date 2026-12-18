import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { parseStudentsFromXlsx } from '../../src/services/import/primecoaching-service.js';
import { IMPORT_SHEET_MAX_STUDENT_ROWS } from '../../src/constants/imported-student.js';

const FORMAT_CHANGED = { error: 'IMPORT_FORMAT_CHANGED', messageCode: 'import.primecoaching.formatChanged', httpStatus: 400 };
const HEADER = ['Nome completo', 'E-mail', 'Data de vencimento', 'Dias restantes'];

// Writes an array-of-arrays sheet (Date values become real date cells) to an .xlsx buffer.
function buildXlsxFromRows(rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows, { cellDates: true }), 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

describe('parseStudentsFromXlsx robustness', () => {
  it('formats a real date cell as dd/mm/yyyy and keeps daysRemaining a number', async () => {
    const buffer = buildXlsxFromRows([HEADER, ['Ana Lima', 'ana@example.com', new Date(2026, 9, 1), 190]]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students[0]).toMatchObject({ expirationDate: '01/10/2026', daysRemaining: 190 });
  });

  it('formats a date cell of type d as dd/mm/yyyy', async () => {
    const sheet = XLSX.utils.aoa_to_sheet([HEADER, ['Ana Lima', 'ana@example.com', null, null]]);
    sheet.C2 = { t: 'd', v: '2027-01-31' };
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');

    const { students } = await parseStudentsFromXlsx(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));

    expect(students[0]).toMatchObject({ expirationDate: '31/01/2027', daysRemaining: null });
  });

  it('rejects a corrupt file with formatChanged instead of an unexpected error', async () => {
    await expect(parseStudentsFromXlsx(Buffer.from('PK\u0003\u0004garbage'))).rejects.toMatchObject(FORMAT_CHANGED);
  });

  it('rejects an empty sheet (no header row) with formatChanged', async () => {
    await expect(parseStudentsFromXlsx(buildXlsxFromRows([]))).rejects.toMatchObject(FORMAT_CHANGED);
  });

  it('rejects a header-only sheet without the PrimeCoaching columns with formatChanged', async () => {
    await expect(parseStudentsFromXlsx(buildXlsxFromRows([['Col A', 'Col B']]))).rejects.toMatchObject(FORMAT_CHANGED);
  });

  it('accepts a header-only PrimeCoaching sheet', async () => {
    const { students, summary } = await parseStudentsFromXlsx(buildXlsxFromRows([HEADER]));

    expect(students).toEqual([]);
    expect(summary.total).toBe(0);
    expect(summary.truncated).toBeUndefined();
  });

  it('reads at most IMPORT_SHEET_MAX_STUDENT_ROWS students and flags summary.truncated', async () => {
    const extraRows = 3;
    const rows = Array.from({ length: IMPORT_SHEET_MAX_STUDENT_ROWS + extraRows }, (_, index) => [`Aluno ${index}`, `aluno${index}@example.com`]);

    const { students, summary } = await parseStudentsFromXlsx(buildXlsxFromRows([HEADER, ...rows]));

    expect(students).toHaveLength(IMPORT_SHEET_MAX_STUDENT_ROWS);
    expect(summary).toMatchObject({ total: IMPORT_SHEET_MAX_STUDENT_ROWS, truncated: true });
  });

  it('does not flag truncated at exactly IMPORT_SHEET_MAX_STUDENT_ROWS students', async () => {
    const rows = Array.from({ length: IMPORT_SHEET_MAX_STUDENT_ROWS }, (_, index) => [`Aluno ${index}`, `aluno${index}@example.com`]);

    const { summary } = await parseStudentsFromXlsx(buildXlsxFromRows([HEADER, ...rows]));

    expect(summary.total).toBe(IMPORT_SHEET_MAX_STUDENT_ROWS);
    expect(summary.truncated).toBeUndefined();
  });
});
