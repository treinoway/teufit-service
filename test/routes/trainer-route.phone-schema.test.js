import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify from 'fastify';
import {
  listStudentsSchema,
  getLinkedStudentSchema,
  listTrainersSchema,
  searchStudentsSchema,
  linkStudentSchema,
} from '../../api/schemas/trainer-route.schema.js';

const STUDENT_ID = '5b1d0c3e-2f4a-4c6b-8d7e-9f0a1b2c3d4e';
const TRAINER_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const PHONE = '+5511988887777';
const LINKED_AT = '2026-09-01T12:00:00.000Z';
const HTTP_OK = 200;
const HTTP_CREATED = 201;

const studentWithPhone = {
  id: STUDENT_ID,
  email: 'student@example.com',
  firstName: 'Aluno',
  lastName: 'Um',
  avatarUrl: null,
  phone: PHONE,
};

const listItemWithPhone = {
  ...studentWithPhone,
  adherence: null,
  adherenceCompleted: null,
  adherenceExpected: null,
  adherenceMonth: '2026-12-01',
  lastWorkoutAt: null,
  currentPrLoad: null,
  currentPrAt: null,
  ready: true,
  blockers: [],
  billingStatus: 'none',
};

const linkedStudentWithPhone = {
  ...studentWithPhone,
  activeOnPlan: true,
  linkedAt: LINKED_AT,
  lastWorkoutAt: null,
};

const trainerWithPhone = {
  id: TRAINER_ID,
  firstName: 'Ana',
  lastName: 'Treinadora',
  avatarUrl: null,
  serviceMode: null,
  address: null,
  socialNetworks: null,
  phone: PHONE,
};

const SERIALIZED_ROUTES = [
  { url: '/trainer/students', schema: listStudentsSchema, status: HTTP_OK, payload: [listItemWithPhone] },
  { url: '/trainer/students/one', schema: getLinkedStudentSchema, status: HTTP_OK, payload: linkedStudentWithPhone },
  { url: '/trainers', schema: listTrainersSchema, status: HTTP_OK, payload: [trainerWithPhone] },
  { url: '/trainer/students/search', schema: searchStudentsSchema, status: HTTP_OK, payload: [studentWithPhone] },
  { url: '/trainer/students/link', schema: linkStudentSchema, status: HTTP_CREATED, payload: studentWithPhone },
];

// Bare Fastify app whose routes answer a fixed payload through each real response schema
async function buildSerializerApp() {
  const app = Fastify({ logger: false });
  for (const { url, schema, status, payload } of SERIALIZED_ROUTES) {
    app.get(url, { schema: { response: { [status]: schema.response[status] } } }, async (_request, reply) => reply.status(status).send(payload));
  }
  await app.ready();
  return app;
}

describe('trainer-route schemas: phone is exposed only on the student list and detail', () => {
  let app;

  beforeAll(async () => {
    app = await buildSerializerApp();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  const serialize = async (url) => (await app.inject({ method: 'GET', url })).json();

  it('should keep phone on each item of GET /trainer/students', async () => {
    const [item] = await serialize('/trainer/students');

    expect(item.phone).toBe(PHONE);
  });

  it('should keep phone on GET /trainer/students/:studentId', async () => {
    const student = await serialize('/trainer/students/one');

    expect(student.phone).toBe(PHONE);
  });

  it('should declare phone as a nullable string on the student list item and detail', () => {
    const listPhone = listStudentsSchema.response[HTTP_OK].items.properties.phone;
    const detailPhone = getLinkedStudentSchema.response[HTTP_OK].properties.phone;

    expect(listPhone).toMatchObject({ type: 'string', nullable: true });
    expect(detailPhone).toMatchObject({ type: 'string', nullable: true });
  });

  it('should strip phone from GET /trainers', async () => {
    const [trainer] = await serialize('/trainers');

    expect(trainer).not.toHaveProperty('phone');
  });

  it('should strip phone from GET /trainer/students/search', async () => {
    const [student] = await serialize('/trainer/students/search');

    expect(student).not.toHaveProperty('phone');
  });

  it('should strip phone from the 201 student profile of POST /trainer/students', async () => {
    const student = await serialize('/trainer/students/link');

    expect(student).not.toHaveProperty('phone');
  });

  it('should not declare phone on the search item shared with the link response', () => {
    expect(searchStudentsSchema.response[HTTP_OK].items.properties).not.toHaveProperty('phone');
    expect(linkStudentSchema.response[HTTP_CREATED].properties).not.toHaveProperty('phone');
  });
});
