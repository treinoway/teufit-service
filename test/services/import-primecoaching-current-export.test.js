import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { parseStudentsFromXlsx } from '../../src/services/import/primecoaching-service.js';

// Header of the "Exportar lista" file PrimeCoaching serves today (Clientes → Todos os clientes), checked on 2026-12-21.
const CURRENT_EXPORT_HEADER = [
  'Nome',
  'E-mail',
  'WhatsApp',
  'Plano contratado',
  'Valor do plano',
  'Status do plano',
  'Data início',
  'Data de vencimento',
  'Cobranças automáticas',
  'Renovações',
  'App instalado',
  'Etiquetas',
  'Sexo',
  'NPS (última nota)',
];

// Writes an array-of-arrays sheet named like the real export to an .xlsx buffer.
function buildXlsxFromRows(rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows), 'Worksheet');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

// One row of the current export with fake data.
function currentExportRow({ name, email, plan = 'Semestral', status = 'Ativo', expiration = '12/11/2027' }) {
  return [name, email, '+55 11 99999-0000', plan, 597, status, '12/05/2027', expiration, 'Não', 2, 'Sim', null, 'Feminino'];
}

describe('parseStudentsFromXlsx with the current PrimeCoaching export', () => {
  it('reads the name from the Nome column and splits it', async () => {
    const buffer = buildXlsxFromRows([CURRENT_EXPORT_HEADER, currentExportRow({ name: 'Ana Paula Lima', email: 'Ana@Example.com' })]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students[0]).toMatchObject({
      fullName: 'Ana Paula Lima',
      firstName: 'Ana',
      lastName: 'Paula Lima',
      email: 'ana@example.com',
      plan: 'Semestral',
      expirationDate: '12/11/2027',
    });
  });

  it('reads the status from the Status do plano column', async () => {
    const buffer = buildXlsxFromRows([
      CURRENT_EXPORT_HEADER,
      currentExportRow({ name: 'Ana Lima', email: 'ana@example.com', status: 'Ativo' }),
      currentExportRow({ name: 'Bia Souza', email: 'bia@example.com', status: 'Pausado' }),
      currentExportRow({ name: 'Caio Reis', email: 'caio@example.com', status: 'Concluído' }),
    ]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students.map((student) => student.status)).toEqual(['Ativo', 'Pausado', 'Concluído']);
  });

  it('turns an N/A expiration date into null', async () => {
    const buffer = buildXlsxFromRows([CURRENT_EXPORT_HEADER, currentExportRow({ name: 'Ana Lima', email: 'ana@example.com', expiration: 'N/A' })]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students[0].expirationDate).toBeNull();
  });

  it('leaves the columns the current export no longer has as null', async () => {
    const buffer = buildXlsxFromRows([CURRENT_EXPORT_HEADER, currentExportRow({ name: 'Ana Lima', email: 'ana@example.com' })]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students[0]).toMatchObject({ daysRemaining: null, anamnesis: null, photos: null, training: null, diet: null, cardio: null });
  });

  it('still reads the old export with Nome completo and Status', async () => {
    const buffer = buildXlsxFromRows([
      ['Nome completo', 'E-mail', 'Plano contratado', 'Status', 'Data de vencimento'],
      ['Ana Lima', 'ana@example.com', 'Mensal', 'Ativo', '01/10/2026'],
    ]);

    const { students } = await parseStudentsFromXlsx(buffer);

    expect(students[0]).toMatchObject({ fullName: 'Ana Lima', status: 'Ativo', plan: 'Mensal', expirationDate: '01/10/2026' });
  });

  it('counts every row of the current export in the summary', async () => {
    const buffer = buildXlsxFromRows([
      CURRENT_EXPORT_HEADER,
      currentExportRow({ name: 'Ana Lima', email: 'ana@example.com' }),
      currentExportRow({ name: 'Bia Souza', email: 'bia@example.com' }),
    ]);

    const { summary } = await parseStudentsFromXlsx(buffer);

    expect(summary).toEqual({ total: 2, withEmail: 2, withoutEmail: 0, duplicateEmails: 0 });
  });
});
