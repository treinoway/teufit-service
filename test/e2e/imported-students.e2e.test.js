import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { prisma } from '../../src/db.js';
import emailHandler from '../../src/config/email-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { createAdminWithToken, createStudentWithToken, createTrainerWithToken, linkStudents } from '../helpers/admin-users.js';
import { createAdminTrainerWithToken } from '../helpers/admin-trainer.js';
import { linkStudentByInvite } from '../helpers/link-student.js';
import { provisionTrainerPlan } from '../helpers/platform-plan.js';
import { PLATFORM_PLAN_ERRORS } from '../../src/constants/platform-plan.js';
import { StudentInviteMessageCode, StudentInviteStatus } from '../../src/constants/student-invite.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const IMPORTED_URL = '/trainer/imported-students';
const INVITE_URL = `${IMPORTED_URL}/invite`;
const PREVIEW_URL = '/trainer/import/primecoaching/preview';
const STUDENT_INVITES_URL = '/trainer/student-invites';
const SOURCE_PRIMECOACHING = 'primecoaching';
const STATUS_NOT_INVITED = 'not_invited';
const STATUS_INVITED = 'invited';
const STATUS_FAILED = 'failed';
const OUTCOME_INVITED = 'invited';
const OUTCOME_FAILED = 'failed';
const REASON_LINKED = 'linked';
const REASON_INVITED = 'invited';
const REASON_IMPORTED = 'imported';
const FORBIDDEN_MESSAGE_CODE = 'auth.forbidden';
const NOT_FOUND_MESSAGE_CODE = 'resource.notFound';
const VALIDATION_MESSAGE_CODE = 'validation.failed';
const FREE_TIER = 'FREE';
const FREE_STUDENT_CAP = 3;
const MAX_IMPORT_STUDENTS = 500;
const MAX_INVITE_IDS = 100;
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const IMPORTED_STUDENT_FIELDS = [
  'id',
  'email',
  'fullName',
  'firstName',
  'lastName',
  'plan',
  'externalStatus',
  'expirationDate',
  'source',
  'status',
  'inviteId',
  'inviteError',
  'invitedAt',
  'createdAt',
];

// Builds the Authorization header for a bearer token.
function bearer(token) {
  return { authorization: `Bearer ${token}` };
}

e2eDescribe('e2e: /trainer/imported-students', () => {
  let app;
  let sequence = 0;
  let sentEmails;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    sentEmails = [];
    for (const method of ['sendStudentInviteEmail', 'sendStudentInviteOpenAppEmail', 'sendExistingUserStudentInviteEmail']) {
      vi.spyOn(emailHandler, method).mockImplementation(async (payload) => {
        sentEmails.push({ method, payload });
      });
    }
  });

  function uniqueEmail(prefix) {
    sequence += 1;
    return `e2e+${prefix}-${Date.now()}-${sequence}@example.com`;
  }

  function postImport(token, students, source = SOURCE_PRIMECOACHING) {
    return app.inject({ method: 'POST', url: IMPORTED_URL, headers: bearer(token), payload: { source, students } });
  }

  async function importEmails(token, emails) {
    const res = await postImport(token, emails.map((email) => ({ email })));
    expect(res.statusCode).toBe(201);
    return res.json().imported;
  }

  function listImported(token) {
    return app.inject({ method: 'GET', url: IMPORTED_URL, headers: bearer(token) });
  }

  function postInvite(token, ids) {
    return app.inject({ method: 'POST', url: INVITE_URL, headers: bearer(token), payload: { ids } });
  }

  function deleteImported(token, id) {
    return app.inject({ method: 'DELETE', url: `${IMPORTED_URL}/${id}`, headers: bearer(token) });
  }

  async function invitePending(token, email) {
    const res = await app.inject({ method: 'POST', url: STUDENT_INVITES_URL, headers: bearer(token), payload: { email } });
    expect(res.statusCode).toBe(201);
    return res.json().invite;
  }

  describe('access (C1)', () => {
    const someId = UNKNOWN_ID;
    const routes = [
      { name: 'preview', method: 'POST', url: PREVIEW_URL, payload: undefined },
      { name: 'import', method: 'POST', url: IMPORTED_URL, payload: { source: SOURCE_PRIMECOACHING, students: [{ email: 'a@example.com' }] } },
      { name: 'list', method: 'GET', url: IMPORTED_URL, payload: undefined },
      { name: 'invite', method: 'POST', url: INVITE_URL, payload: { ids: [someId] } },
      { name: 'remove', method: 'DELETE', url: `${IMPORTED_URL}/${someId}`, payload: undefined },
    ];

    for (const route of routes) {
      it(`C1 ${route.name}: returns 403 auth.forbidden for a trainer without the admin role`, async () => {
        const { accessToken, trainerId } = await createTrainerWithToken(app);
        await provisionTrainerPlan(trainerId);

        const res = await app.inject({ method: route.method, url: route.url, headers: bearer(accessToken), payload: route.payload });

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ messageCode: FORBIDDEN_MESSAGE_CODE, message: expect.any(String) });
      });

      it(`C1 ${route.name}: returns 403 auth.forbidden for an admin without the trainer role`, async () => {
        const { accessToken } = await createAdminWithToken(app);

        const res = await app.inject({ method: route.method, url: route.url, headers: bearer(accessToken), payload: route.payload });

        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ messageCode: FORBIDDEN_MESSAGE_CODE });
      });

      it(`C1 ${route.name}: returns 401 without a token`, async () => {
        const res = await app.inject({ method: route.method, url: route.url, payload: route.payload });

        expect(res.statusCode).toBe(401);
      });
    }

    it('C1 a non-admin trainer cannot create imported students through the forbidden route', async () => {
      const { accessToken, trainerId } = await createTrainerWithToken(app);
      await provisionTrainerPlan(trainerId);

      await postImport(accessToken, [{ email: uniqueEmail('blocked') }]);

      expect(await prisma.studentInvite.count({ where: { trainerId } })).toBe(0);
      const admin = await createAdminTrainerWithToken(app);
      expect((await listImported(admin.accessToken)).json().items).toEqual([]);
    });
  });

  describe('import (C5)', () => {
    it('C5 returns 201 with each new email imported as not_invited and the full ImportedStudent shape', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const email = uniqueEmail('new');

      const res = await postImport(accessToken, [
        {
          email,
          fullName: 'Nicolle Costa',
          firstName: 'Nicolle',
          lastName: 'Costa',
          plan: 'Semestral',
          status: 'Entregue',
          expirationDate: '2026-10-01',
        },
      ]);

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.skipped).toEqual([]);
      expect(body.imported).toHaveLength(1);
      const [row] = body.imported;
      expect(Object.keys(row).sort()).toEqual(expect.arrayContaining([...IMPORTED_STUDENT_FIELDS].sort()));
      expect(row).toMatchObject({
        id: expect.stringMatching(UUID_PATTERN),
        email,
        fullName: 'Nicolle Costa',
        firstName: 'Nicolle',
        lastName: 'Costa',
        plan: 'Semestral',
        externalStatus: 'Entregue',
        expirationDate: '2026-10-01',
        source: SOURCE_PRIMECOACHING,
        status: STATUS_NOT_INVITED,
        inviteId: null,
        inviteError: null,
        invitedAt: null,
      });
      expect(new Date(row.createdAt).toISOString()).toBe(row.createdAt);
    });

    it('C5 accepts the dd/mm/yyyy expiration date the preview returns and stores it as YYYY-MM-DD', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, [{ email: uniqueEmail('date'), expirationDate: '01/10/2026' }]);

      expect(res.statusCode).toBe(201);
      expect(res.json().imported[0].expirationDate).toBe('2026-10-01');
    });

    it('C5 returns null for optional fields that were not sent', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, [{ email: uniqueEmail('bare') }]);

      expect(res.statusCode).toBe(201);
      expect(res.json().imported[0]).toMatchObject({
        fullName: null,
        firstName: null,
        lastName: null,
        plan: null,
        externalStatus: null,
        expirationDate: null,
      });
    });

    it('C5 creates no StudentInvite and sends no email', async () => {
      const { accessToken, trainerId } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, [{ email: uniqueEmail('a') }, { email: uniqueEmail('b') }]);

      expect(res.statusCode).toBe(201);
      expect(await prisma.studentInvite.count({ where: { trainerId } })).toBe(0);
      expect(sentEmails).toEqual([]);
    });

    it('C5 normalizes emails to lowercase and imports a repeated email once', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const email = uniqueEmail('mixed');

      const res = await postImport(accessToken, [{ email: `  ${email.toUpperCase()} ` }, { email }]);

      expect(res.statusCode).toBe(201);
      expect(res.json().imported.map((row) => row.email)).toEqual([email]);
      expect((await listImported(accessToken)).json().items).toHaveLength(1);
    });

    it('C5 skips emails already linked, already invited or already imported, with the reason', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const linked = await createStudentWithToken(app);
      await linkStudentByInvite(app, { trainerToken: accessToken, email: linked.email });
      const invitedEmail = uniqueEmail('invited');
      await invitePending(accessToken, invitedEmail);
      const importedEmail = uniqueEmail('imported');
      await importEmails(accessToken, [importedEmail]);
      const freshEmail = uniqueEmail('fresh');

      const res = await postImport(accessToken, [
        { email: linked.email.toUpperCase() },
        { email: invitedEmail },
        { email: importedEmail },
        { email: freshEmail },
      ]);

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.imported.map((row) => row.email)).toEqual([freshEmail]);
      expect(body.skipped).toEqual(
        expect.arrayContaining([
          { email: linked.email.toLowerCase(), reason: REASON_LINKED },
          { email: invitedEmail, reason: REASON_INVITED },
          { email: importedEmail, reason: REASON_IMPORTED },
        ]),
      );
      expect(body.skipped).toHaveLength(3);
    });

    it("C5 imports emails that only another trainer has linked, invited or imported", async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const other = await createAdminTrainerWithToken(app);
      const otherInvited = uniqueEmail('other-invited');
      await invitePending(other.accessToken, otherInvited);
      const otherImported = uniqueEmail('other-imported');
      await importEmails(other.accessToken, [otherImported]);

      const res = await postImport(accessToken, [{ email: otherInvited }, { email: otherImported }]);

      expect(res.statusCode).toBe(201);
      expect(res.json().imported.map((row) => row.email).sort()).toEqual([otherInvited, otherImported].sort());
      expect(res.json().skipped).toEqual([]);
    });

    it('C5 returns 400 validation.failed for an empty students list', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, []);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C5 returns 400 validation.failed for more than 500 students', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const students = Array.from({ length: MAX_IMPORT_STUDENTS + 1 }, (_, index) => ({ email: `bulk-${index}@example.com` }));

      const res = await postImport(accessToken, students);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C5 returns 400 validation.failed when a student has no email', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, [{ fullName: 'Sem Email' }]);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C5 returns 400 validation.failed for an unknown source', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postImport(accessToken, [{ email: uniqueEmail('src') }], 'other-system');

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });
  });

  describe('list (C6)', () => {
    it("C6 returns only the caller's imported students, newest first", async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const other = await createAdminTrainerWithToken(app);
      const olderEmail = uniqueEmail('older');
      const newerEmail = uniqueEmail('newer');
      await importEmails(accessToken, [olderEmail]);
      await importEmails(accessToken, [newerEmail]);
      await importEmails(other.accessToken, [uniqueEmail('other')]);

      const res = await listImported(accessToken);

      expect(res.statusCode).toBe(200);
      expect(res.json().items.map((row) => row.email)).toEqual([newerEmail, olderEmail]);
    });

    it('C6 lists each item with the ImportedStudent shape', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      await postImport(accessToken, [{ email: uniqueEmail('shape'), fullName: 'Ana Lima', plan: 'Mensal', status: 'Ativo', expirationDate: '2027-01-31' }]);

      const res = await listImported(accessToken);

      expect(res.statusCode).toBe(200);
      const [item] = res.json().items;
      expect(Object.keys(item)).toEqual(expect.arrayContaining(IMPORTED_STUDENT_FIELDS));
      expect(item).toMatchObject({
        fullName: 'Ana Lima',
        plan: 'Mensal',
        externalStatus: 'Ativo',
        expirationDate: expect.stringMatching(DATE_ONLY_PATTERN),
        status: STATUS_NOT_INVITED,
        inviteError: null,
      });
    });

    it('C6 returns an empty list when the trainer has no imported students', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await listImported(accessToken);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [] });
    });
  });

  describe('invite (C7)', () => {
    it('C7 invites each id through the invite flow: row becomes invited with inviteId and a pending StudentInvite exists', async () => {
      const { accessToken, trainerId } = await createAdminTrainerWithToken(app);
      const email = uniqueEmail('invite-ok');
      const [row] = await importEmails(accessToken, [email]);

      const res = await postInvite(accessToken, [row.id]);

      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual([expect.objectContaining({ id: row.id, outcome: OUTCOME_INVITED })]);
      const invite = await prisma.studentInvite.findFirst({ where: { trainerId, email } });
      expect(invite).toMatchObject({ status: StudentInviteStatus.PENDING });
      const [listed] = (await listImported(accessToken)).json().items;
      expect(listed).toMatchObject({ id: row.id, status: STATUS_INVITED, inviteId: invite.id, inviteError: null });
      expect(new Date(listed.invitedAt).toISOString()).toBe(listed.invitedAt);
      expect(sentEmails.map((sent) => sent.payload.to)).toContain(email);
    });

    it('C7 marks every row failed with platformPlan.studentCapExceeded when the plan cap is reached', async () => {
      const { accessToken, trainerId } = await createAdminTrainerWithToken(app, { tier: FREE_TIER });
      await linkStudents(app, trainerId, { count: FREE_STUDENT_CAP });
      const rows = await importEmails(accessToken, [uniqueEmail('cap-a'), uniqueEmail('cap-b')]);
      const capCode = PLATFORM_PLAN_ERRORS.STUDENT_CAP_EXCEEDED.messageCode;

      const res = await postInvite(accessToken, rows.map((row) => row.id));

      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual(
        expect.arrayContaining(rows.map((row) => ({ id: row.id, outcome: OUTCOME_FAILED, messageCode: capCode }))),
      );
      const items = (await listImported(accessToken)).json().items;
      for (const item of items) {
        expect(item).toMatchObject({ status: STATUS_FAILED, inviteError: capCode, inviteId: null });
      }
      expect(await prisma.studentInvite.count({ where: { trainerId } })).toBe(0);
    });

    it('C7 keeps processing after a refusal: already-linked fails, the next id is invited', async () => {
      const { accessToken, trainerId } = await createAdminTrainerWithToken(app);
      const student = await createStudentWithToken(app);
      const freshEmail = uniqueEmail('after-refusal');
      const [linkedRow, freshRow] = await importEmails(accessToken, [student.email, freshEmail]);
      await linkStudentByInvite(app, { trainerToken: accessToken, email: student.email });

      const res = await postInvite(accessToken, [linkedRow.id, freshRow.id]);

      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual(
        expect.arrayContaining([
          { id: linkedRow.id, outcome: OUTCOME_FAILED, messageCode: StudentInviteMessageCode.ALREADY_LINKED },
          expect.objectContaining({ id: freshRow.id, outcome: OUTCOME_INVITED }),
        ]),
      );
      const byId = Object.fromEntries((await listImported(accessToken)).json().items.map((item) => [item.id, item]));
      expect(byId[linkedRow.id]).toMatchObject({ status: STATUS_FAILED, inviteError: StudentInviteMessageCode.ALREADY_LINKED });
      expect(byId[freshRow.id]).toMatchObject({ status: STATUS_INVITED, inviteError: null });
      expect(await prisma.studentInvite.count({ where: { trainerId, email: freshEmail, status: StudentInviteStatus.PENDING } })).toBe(1);
    });

    it("C7 reports resource.notFound for unknown ids and another trainer's ids without failing the call", async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const other = await createAdminTrainerWithToken(app);
      const [otherRow] = await importEmails(other.accessToken, [uniqueEmail('other-row')]);
      const [ownRow] = await importEmails(accessToken, [uniqueEmail('own-row')]);

      const res = await postInvite(accessToken, [UNKNOWN_ID, otherRow.id, ownRow.id]);

      expect(res.statusCode).toBe(200);
      expect(res.json().results).toEqual(
        expect.arrayContaining([
          { id: UNKNOWN_ID, outcome: OUTCOME_FAILED, messageCode: NOT_FOUND_MESSAGE_CODE },
          { id: otherRow.id, outcome: OUTCOME_FAILED, messageCode: NOT_FOUND_MESSAGE_CODE },
          expect.objectContaining({ id: ownRow.id, outcome: OUTCOME_INVITED }),
        ]),
      );
      const [otherListed] = (await listImported(other.accessToken)).json().items;
      expect(otherListed).toMatchObject({ status: STATUS_NOT_INVITED, inviteId: null });
    });

    it('C7 returns 400 validation.failed for an empty ids list', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postInvite(accessToken, []);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C7 returns 400 validation.failed for more than 100 ids', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const ids = Array.from({ length: MAX_INVITE_IDS + 1 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);

      const res = await postInvite(accessToken, ids);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });

    it('C7 returns 400 validation.failed for an id that is not a uuid', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await postInvite(accessToken, ['not-a-uuid']);

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: VALIDATION_MESSAGE_CODE });
    });
  });

  describe('remove (C8)', () => {
    it('C8 returns 204 and the imported student leaves the list', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const [keep, drop] = await importEmails(accessToken, [uniqueEmail('keep'), uniqueEmail('drop')]);

      const res = await deleteImported(accessToken, drop.id);

      expect(res.statusCode).toBe(204);
      expect((await listImported(accessToken)).json().items.map((item) => item.id)).toEqual([keep.id]);
    });

    it("C8 returns 404 resource.notFound for another trainer's imported student and keeps it", async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const other = await createAdminTrainerWithToken(app);
      const [otherRow] = await importEmails(other.accessToken, [uniqueEmail('not-yours')]);

      const res = await deleteImported(accessToken, otherRow.id);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ messageCode: NOT_FOUND_MESSAGE_CODE, message: expect.any(String) });
      expect((await listImported(other.accessToken)).json().items.map((item) => item.id)).toEqual([otherRow.id]);
    });

    it('C8 returns 404 resource.notFound for an unknown id', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);

      const res = await deleteImported(accessToken, UNKNOWN_ID);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ messageCode: NOT_FOUND_MESSAGE_CODE });
    });

    it('C8 lets the email be imported again after removal', async () => {
      const { accessToken } = await createAdminTrainerWithToken(app);
      const email = uniqueEmail('again');
      const [row] = await importEmails(accessToken, [email]);
      await deleteImported(accessToken, row.id);

      const res = await postImport(accessToken, [{ email }]);

      expect(res.statusCode).toBe(201);
      expect(res.json().imported.map((item) => item.email)).toEqual([email]);
    });
  });
});
