import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import * as XLSX from 'xlsx';
import emailHandler from '../../src/config/email-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { createStudentWithToken } from '../helpers/admin-users.js';
import { createAdminTrainerWithToken } from '../helpers/admin-trainer.js';
import { StudentInviteMessageCode } from '../../src/constants/student-invite.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const IMPORTED_URL = '/trainer/imported-students';
const PREVIEW_URL = '/trainer/import/primecoaching/preview';
const SOURCE_PRIMECOACHING = 'primecoaching';
const TEXT_MAX_LENGTH = 200;
const MULTIPART_BOUNDARY = 'TreinowayRobustnessBoundary';
const FORMAT_CHANGED = { error: 'IMPORT_FORMAT_CHANGED', messageCode: 'import.primecoaching.formatChanged' };

// Builds the Authorization header for a bearer token.
function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

// Wraps a file buffer in a multipart/form-data body under the `file` field.
function buildMultipart(buffer) {
  const head = Buffer.from(
    `--${MULTIPART_BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="alunos.xlsx"\r\n`
      + 'Content-Type: application/octet-stream\r\n\r\n',
  );
  const tail = Buffer.from(`\r\n--${MULTIPART_BOUNDARY}--\r\n`);
  return { payload: Buffer.concat([head, buffer, tail]), contentType: `multipart/form-data; boundary=${MULTIPART_BOUNDARY}` };
}

// Writes an array-of-arrays sheet (Date values become real date cells) to an .xlsx buffer.
function buildXlsxFromRows(rows) {
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet(rows, { cellDates: true }), 'Sheet1');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

e2eDescribe('e2e: imported students robustness', () => {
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
    for (const method of ['sendStudentInviteEmail', 'sendStudentInviteOpenAppEmail', 'sendExistingUserStudentInviteEmail']) {
      vi.spyOn(emailHandler, method).mockResolvedValue(undefined);
    }
  });

  function uniqueEmail(prefix) {
    sequence += 1;
    return `e2e+${prefix}-${Date.now()}-${sequence}@example.com`;
  }

  function postImport(token, students) {
    return app.inject({ method: 'POST', url: IMPORTED_URL, headers: bearer(token), payload: { source: SOURCE_PRIMECOACHING, students } });
  }

  function postPreview(token, buffer) {
    const { payload, contentType } = buildMultipart(buffer);
    return app.inject({ method: 'POST', url: PREVIEW_URL, headers: { ...bearer(token), 'content-type': contentType }, payload });
  }

  it('imports the valid rows and skips a malformed email with reason invalid instead of a 400', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);
    const goodEmail = uniqueEmail('good');

    const res = await postImport(accessToken, [{ email: 'nao-e-email' }, { email: goodEmail }]);

    expect(res.statusCode).toBe(201);
    expect(res.json().imported.map((row) => row.email)).toEqual([goodEmail]);
    expect(res.json().skipped).toEqual([{ email: 'nao-e-email', reason: 'invalid' }]);
  });

  it('cuts text fields longer than 200 characters instead of a 400', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);

    const res = await postImport(accessToken, [{ email: uniqueEmail('long'), fullName: 'n'.repeat(500), plan: 'p'.repeat(300) }]);

    expect(res.statusCode).toBe(201);
    const [row] = res.json().imported;
    expect(row.fullName).toHaveLength(TEXT_MAX_LENGTH);
    expect(row.plan).toHaveLength(TEXT_MAX_LENGTH);
  });

  it('still returns 400 validation.failed for an empty email', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);

    const res = await postImport(accessToken, [{ email: '' }]);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ messageCode: 'validation.failed' });
  });

  it('preview answers 400 formatChanged for a corrupt file', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);

    const res = await postPreview(accessToken, Buffer.from('PK\u0003\u0004garbage'));

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject(FORMAT_CHANGED);
  });

  it('preview answers 400 formatChanged for an empty sheet', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);

    const res = await postPreview(accessToken, buildXlsxFromRows([]));

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject(FORMAT_CHANGED);
  });

  it('preview returns a real date cell as dd/mm/yyyy and no truncated flag for a small sheet', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);
    const email = uniqueEmail('date');

    const res = await postPreview(accessToken, buildXlsxFromRows([
      ['Nome completo', 'E-mail', 'Data de vencimento', 'Dias restantes'],
      ['Ana Lima', email, new Date(2026, 9, 1), 190],
    ]));

    expect(res.statusCode).toBe(200);
    expect(res.json().students[0]).toMatchObject({ email, expirationDate: '01/10/2026', daysRemaining: 190 });
    expect(res.json().summary.truncated).toBeUndefined();
  });

  it('an invited row keeps status invited and its inviteId after the student accepted and the trainer re-invites', async () => {
    const { accessToken } = await createAdminTrainerWithToken(app);
    const student = await createStudentWithToken(app);
    const [row] = (await postImport(accessToken, [{ email: student.email }])).json().imported;
    await app.inject({ method: 'POST', url: `${IMPORTED_URL}/invite`, headers: bearer(accessToken), payload: { ids: [row.id] } });
    const [invited] = (await app.inject({ method: 'GET', url: IMPORTED_URL, headers: bearer(accessToken) })).json().items;
    expect(invited).toMatchObject({ status: 'invited', inviteId: expect.any(String) });
    const accept = await app.inject({
      method: 'POST',
      url: `/my/trainer/invites/${invited.inviteId}/accept`,
      headers: bearer(student.accessToken),
      payload: {},
    });
    expect(accept.statusCode).toBe(200);

    const res = await app.inject({ method: 'POST', url: `${IMPORTED_URL}/invite`, headers: bearer(accessToken), payload: { ids: [row.id] } });

    expect(res.json().results).toEqual([{ id: row.id, outcome: 'failed', messageCode: StudentInviteMessageCode.ALREADY_LINKED }]);
    const [after] = (await app.inject({ method: 'GET', url: IMPORTED_URL, headers: bearer(accessToken) })).json().items;
    expect(after).toMatchObject({ status: 'invited', inviteId: invited.inviteId });
  });
});
