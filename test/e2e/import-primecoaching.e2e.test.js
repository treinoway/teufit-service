import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { createAdminWithToken, createStudentWithToken, createTrainerWithToken } from '../helpers/admin-users.js';
import { createAdminTrainerWithToken } from '../helpers/admin-trainer.js';
import { linkStudentByInvite } from '../helpers/link-student.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const PREVIEW_URL = '/trainer/import/primecoaching/preview';
const IMPORTED_URL = '/trainer/imported-students';
const INVITES_URL = '/trainer/student-invites';
const SOURCE_PRIMECOACHING = 'primecoaching';
const EXISTING_LINKED = 'linked';
const EXISTING_INVITED = 'invited';
const EXISTING_IMPORTED = 'imported';
const FORBIDDEN_MESSAGE_CODE = 'auth.forbidden';
const FORMAT_CHANGED_ERROR = 'IMPORT_FORMAT_CHANGED';
const FORMAT_CHANGED_MESSAGE_CODE = 'import.primecoaching.formatChanged';
const VALIDATION_ERROR = 'VALIDATION_ERROR';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const MULTIPART_BOUNDARY = 'TreinowayImportBoundary7MA4YWxkTrZu0gW';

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

const PREVIEW_STUDENT_FIELDS = [
  'fullName',
  'firstName',
  'lastName',
  'email',
  'plan',
  'status',
  'expirationDate',
  'daysRemaining',
  'anamnesis',
  'photos',
  'training',
  'diet',
  'cardio',
  'duplicateEmail',
  'existing',
];

// Builds an in-memory .xlsx buffer from JSON rows with an explicit header order.
function buildXlsx(rows, header) {
  const workbook = XLSX.utils.book_new();
  const sheet = XLSX.utils.json_to_sheet(rows, { header });
  XLSX.utils.book_append_sheet(workbook, sheet, 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

// Builds a PrimeCoaching export with the given rows (missing columns become empty cells).
function buildPrimeCoachingXlsx(rows) {
  const sheetRows = rows.map((row) => Object.fromEntries(PRIMECOACHING_HEADER.map((column) => [column, row[column] ?? ''])));
  return buildXlsx(sheetRows, PRIMECOACHING_HEADER);
}

// Wraps a file buffer in a multipart/form-data body under the `file` field.
function buildMultipart(buffer, { filename = 'alunos.xlsx', field = 'file' } = {}) {
  const head = Buffer.from(
    `--${MULTIPART_BOUNDARY}\r\n` +
      `Content-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
      `Content-Type: ${XLSX_MIME}\r\n\r\n`,
  );
  const tail = Buffer.from(`\r\n--${MULTIPART_BOUNDARY}--\r\n`);
  return {
    payload: Buffer.concat([head, buffer, tail]),
    contentType: `multipart/form-data; boundary=${MULTIPART_BOUNDARY}`,
  };
}

// Builds the Authorization header for a bearer token.
function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

e2eDescribe('e2e: POST /trainer/import/primecoaching/preview', () => {
  let app;
  let sequence = 0;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
  });

  function uniqueEmail(prefix) {
    sequence += 1;
    return `e2e+${prefix}-${Date.now()}-${sequence}@example.com`;
  }

  function postPreview(token, buffer) {
    const { payload, contentType } = buildMultipart(buffer);
    return app.inject({
      method: 'POST',
      url: PREVIEW_URL,
      headers: { ...(token ? bearer(token) : {}), 'content-type': contentType },
      payload,
    });
  }

  describe('access (C1)', () => {
    it('C1 returns 401 without a token', async () => {
      const res = await postPreview(null, buildPrimeCoachingXlsx([]));

      expect(res.statusCode).toBe(401);
    });

    it('C1 returns 403 auth.forbidden for a trainer without the admin role', async () => {
      const { accessToken, trainerId } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId);

      const res = await postPreview(accessToken, buildPrimeCoachingXlsx([]));

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ messageCode: FORBIDDEN_MESSAGE_CODE, message: expect.any(String) });
    });

    it('C1 returns 403 auth.forbidden for an admin without the trainer role', async () => {
      const { accessToken } = await createAdminWithToken(app);

      const res = await postPreview(accessToken, buildPrimeCoachingXlsx([]));

      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ messageCode: FORBIDDEN_MESSAGE_CODE });
    });
  });

  describe('preview (C2)', () => {
    it('C2 returns 200 with the parsed students and the summary', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const buffer = buildPrimeCoachingXlsx([
        {
          'Nome completo': 'Nicolle Costa',
          'E-mail': '  NICOLLE@Example.com ',
          'Plano contratado': 'Semestral',
          Status: 'Entregue',
          'Data de vencimento': '01/10/2026',
          'Dias restantes': '190.0',
          Anamnese: 'Enviado',
          Fotos: 'Enviado',
          Treino: 'Prescrito',
          Dieta: 'Prescrito',
          Cardio: 'Prescrito',
        },
        { 'Nome completo': 'Sem Email', 'E-mail': '' },
      ]);

      const res = await postPreview(accessToken, buffer);

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.summary).toEqual({ total: 2, withEmail: 1, withoutEmail: 1, duplicateEmails: 0 });
      expect(body.students).toHaveLength(1);
      expect(body.students[0]).toEqual({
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
        existing: null,
      });
    });

    it('C2 returns every preview field on each student', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const buffer = buildPrimeCoachingXlsx([{ 'Nome completo': 'Ana', 'E-mail': 'ana@example.com' }]);

      const res = await postPreview(accessToken, buffer);

      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json().students[0]).sort()).toEqual([...PREVIEW_STUDENT_FIELDS].sort());
    });

    it('C2 flags emails repeated inside the file', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const buffer = buildPrimeCoachingXlsx([
        { 'Nome completo': 'Alice', 'E-mail': 'dupe@example.com' },
        { 'Nome completo': 'Bob', 'E-mail': 'Dupe@Example.com' },
      ]);

      const res = await postPreview(accessToken, buffer);

      expect(res.statusCode).toBe(200);
      expect(res.json().students.map((student) => student.duplicateEmail)).toEqual([true, true]);
      expect(res.json().summary.duplicateEmails).toBe(1);
    });

    it('C2 saves nothing: no imported student and no invite after a preview', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      await postPreview(accessToken, buildPrimeCoachingXlsx([{ 'Nome completo': 'Ana', 'E-mail': 'ana@example.com' }]));

      const listRes = await app.inject({ method: 'GET', url: IMPORTED_URL, headers: bearer(accessToken) });
      const invitesRes = await app.inject({ method: 'GET', url: INVITES_URL, headers: bearer(accessToken) });

      expect(listRes.statusCode).toBe(200);
      expect(listRes.json().items).toEqual([]);
      expect(invitesRes.json().items).toEqual([]);
    });
  });

  describe('existing marks (C3)', () => {
    it('C3 marks students linked, invited or imported by this trainer and leaves the rest null', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const linkedStudent = await createStudentWithToken(app);
      await linkStudentByInvite(app, { trainerToken: accessToken, email: linkedStudent.email });
      const invitedEmail = uniqueEmail('invited');
      const invitedRes = await app.inject({ method: 'POST', url: INVITES_URL, headers: bearer(accessToken), payload: { email: invitedEmail } });
      expect(invitedRes.statusCode).toBe(201);
      const importedEmail = uniqueEmail('imported');
      const importRes = await app.inject({
        method: 'POST',
        url: IMPORTED_URL,
        headers: bearer(accessToken),
        payload: { source: SOURCE_PRIMECOACHING, students: [{ email: importedEmail, fullName: 'Imported One' }] },
      });
      expect(importRes.statusCode).toBe(201);
      const freshEmail = uniqueEmail('fresh');

      const res = await postPreview(
        accessToken,
        buildPrimeCoachingXlsx([
          { 'Nome completo': 'Linked', 'E-mail': linkedStudent.email.toUpperCase() },
          { 'Nome completo': 'Invited', 'E-mail': invitedEmail },
          { 'Nome completo': 'Imported', 'E-mail': importedEmail },
          { 'Nome completo': 'Fresh', 'E-mail': freshEmail },
        ]),
      );

      expect(res.statusCode).toBe(200);
      const existingByEmail = Object.fromEntries(res.json().students.map((student) => [student.email, student.existing]));
      expect(existingByEmail).toEqual({
        [linkedStudent.email.toLowerCase()]: EXISTING_LINKED,
        [invitedEmail]: EXISTING_INVITED,
        [importedEmail]: EXISTING_IMPORTED,
        [freshEmail]: null,
      });
    });

    it("C3 ignores another trainer's students, invites and imported students", async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const other = await createAdminTrainerWithToken(app);
      const otherLinked = await createStudentWithToken(app);
      await linkStudentByInvite(app, { trainerToken: other.accessToken, email: otherLinked.email });
      const otherInvited = uniqueEmail('other-invited');
      await app.inject({ method: 'POST', url: INVITES_URL, headers: bearer(other.accessToken), payload: { email: otherInvited } });
      const otherImported = uniqueEmail('other-imported');
      const importRes = await app.inject({
        method: 'POST',
        url: IMPORTED_URL,
        headers: bearer(other.accessToken),
        payload: { source: SOURCE_PRIMECOACHING, students: [{ email: otherImported }] },
      });
      expect(importRes.statusCode).toBe(201);

      const res = await postPreview(
        accessToken,
        buildPrimeCoachingXlsx([
          { 'Nome completo': 'A', 'E-mail': otherLinked.email },
          { 'Nome completo': 'B', 'E-mail': otherInvited },
          { 'Nome completo': 'C', 'E-mail': otherImported },
        ]),
      );

      expect(res.statusCode).toBe(200);
      expect(res.json().students.map((student) => student.existing)).toEqual([null, null, null]);
    });

    it('C3 does not mark an email whose invite was revoked', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const revokedEmail = uniqueEmail('revoked');
      const inviteRes = await app.inject({ method: 'POST', url: INVITES_URL, headers: bearer(accessToken), payload: { email: revokedEmail } });
      expect(inviteRes.statusCode).toBe(201);
      const revokeRes = await app.inject({
        method: 'DELETE',
        url: `${INVITES_URL}/${inviteRes.json().invite.id}`,
        headers: bearer(accessToken),
      });
      expect(revokeRes.statusCode).toBeLessThan(300);

      const res = await postPreview(accessToken, buildPrimeCoachingXlsx([{ 'Nome completo': 'R', 'E-mail': revokedEmail }]));

      expect(res.statusCode).toBe(200);
      expect(res.json().students[0].existing).toBeNull();
    });
  });

  describe('format and request errors (C4)', () => {
    it('C4 returns 400 import.primecoaching.formatChanged when the PrimeCoaching columns are missing', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const buffer = buildXlsx([{ 'Col A': 'foo', 'Col B': 'bar' }], ['Col A', 'Col B']);

      const res = await postPreview(accessToken, buffer);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: FORMAT_CHANGED_ERROR,
        messageCode: FORMAT_CHANGED_MESSAGE_CODE,
        message: expect.any(String),
      });
    });

    it('C4 returns 400 validation.failed when the request is not multipart', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await app.inject({ method: 'POST', url: PREVIEW_URL, headers: bearer(accessToken) });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C4 returns 400 validation.failed when the multipart body has no file', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const payload = `--${MULTIPART_BOUNDARY}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello\r\n--${MULTIPART_BOUNDARY}--\r\n`;

      const res = await app.inject({
        method: 'POST',
        url: PREVIEW_URL,
        headers: { ...bearer(accessToken), 'content-type': `multipart/form-data; boundary=${MULTIPART_BOUNDARY}` },
        payload,
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ error: VALIDATION_ERROR, messageCode: VALIDATION_MESSAGE_CODE });
    });
  });
});
