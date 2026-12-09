import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, describe, it, expect } from 'vitest';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { prisma } from '../../src/db.js';
import {
  createUser,
  createNutritionist,
  createLinkedPatient,
  auth,
  expectErrorContract,
  inviteByEmail,
  declineInvite,
  getPlan,
} from '../helpers/nutrition-e2e.js';
import { PatientInviteStatus, PlanStatus } from '../../src/constants/nutrition.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

const PatientStatus = Object.freeze({ NONE: 'none', INVITED: 'invited', DECLINED: 'declined', LINKED: 'linked' });
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const NOTHING = Object.freeze({ status: PatientStatus.NONE, invite: null, plan: null });

e2eDescribe('e2e: GET /nutritionist/patients/:patientId/status', () => {
  let app;
  let nutri;

  beforeAll(async () => {
    app = await setupApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(async () => {
    await cleanDatabase();
    nutri = await createNutritionist(app);
  });

  function getStatus(token, patientId) {
    return app.inject({ method: 'GET', url: `/nutritionist/patients/${patientId}/status`, headers: auth(token) });
  }

  async function inviteUser(email) {
    const res = await inviteByEmail(app, nutri, email);
    expect(res.statusCode).toBe(201);
    return res.json().invite;
  }

  describe('access control', () => {
    it('should answer 401 without authentication', async () => {
      const res = await app.inject({ method: 'GET', url: `/nutritionist/patients/${UNKNOWN_ID}/status` });

      expect(res.statusCode).toBe(401);
    });

    it('should answer 403 for a user without the nutritionist role', async () => {
      const plain = await createUser(app, 'plain');
      const patient = await createUser(app, 'patient');

      const res = await getStatus(plain.accessToken, patient.userId);

      expectErrorContract(res, { statusCode: 403 });
    });

    it('should answer 400 VALIDATION_ERROR for a patientId that is not a uuid', async () => {
      const res = await getStatus(nutri.accessToken, 'not-a-uuid');

      expectErrorContract(res, { statusCode: 400, error: 'VALIDATION_ERROR', messageCode: 'validation.failed' });
    });
  });

  describe('linked patient', () => {
    it('should answer 200 linked with a null plan and create no plan', async () => {
      const patient = await createLinkedPatient(app, nutri);

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: PatientStatus.LINKED, invite: null, plan: null });
      expect(await prisma.dietProtocol.count({ where: { assigneeId: patient.userId } })).toBe(0);
    });

    it('should answer the draft plan summary once the plan exists', async () => {
      const patient = await createLinkedPatient(app, nutri);
      const plan = await getPlan(app, nutri, patient.userId);

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: PatientStatus.LINKED,
        invite: null,
        plan: { id: plan.id, status: PlanStatus.DRAFT, publishedAt: null, hasUnpublishedChanges: false },
      });
    });
  });

  describe('invited patient', () => {
    it('should answer 200 invited with the pending invite', async () => {
      const patient = await createUser(app, 'patient');
      const created = await inviteUser(patient.email);

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: PatientStatus.INVITED,
        invite: {
          id: created.id,
          email: patient.email,
          status: PatientInviteStatus.PENDING,
          canResend: false,
          resendAvailableAt: expect.any(String),
          sendCount: 1,
        },
        plan: null,
      });
    });

    it('should answer 200 declined after the patient declines', async () => {
      const patient = await createUser(app, 'patient');
      const created = await inviteUser(patient.email);
      expect((await declineInvite(app, patient, created.id)).statusCode).toBe(200);

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        status: PatientStatus.DECLINED,
        invite: { id: created.id, status: PatientInviteStatus.DECLINED },
        plan: null,
      });
    });
  });

  describe('nothing to report', () => {
    it('should answer 200 none for an unknown patient id', async () => {
      const res = await getStatus(nutri.accessToken, UNKNOWN_ID);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(NOTHING);
    });

    it('should answer 200 none for an existing user without link or invite, without the user data', async () => {
      const patient = await createUser(app, 'patient');

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(NOTHING);
    });

    it('should answer none for a patient linked only to another nutritionist', async () => {
      const other = await createNutritionist(app);
      const patient = await createLinkedPatient(app, other);

      const res = await getStatus(nutri.accessToken, patient.userId);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual(NOTHING);
    });
  });
});
