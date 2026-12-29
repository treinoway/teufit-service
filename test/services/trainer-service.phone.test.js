import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/services/platform-plan-service.js', () => ({
  assertStudentCap: vi.fn(),
}));

vi.mock('../../src/db.js', () => ({
  prisma: {
    $queryRaw: vi.fn(),
    trainer: { findMany: vi.fn(), findUnique: vi.fn() },
    trainerStudent: { findMany: vi.fn(), findUnique: vi.fn() },
    trainingProtocol: { findMany: vi.fn() },
    workoutSession: { groupBy: vi.fn() },
    studentSubscription: { findMany: vi.fn() },
    subscriptionPayment: { findMany: vi.fn() },
  },
}));

vi.mock('../../src/config/s3-bucket-handler.js', () => ({
  default: { resolveUrl: vi.fn() },
}));

vi.mock('../../src/services/challenge-participant-sync.js', () => ({
  joinAllModeChallenges: vi.fn(),
}));

vi.mock('../../src/config/email-handler.js', () => ({
  default: { sendStudentLinkedEmail: vi.fn() },
}));

import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { listStudents, getLinkedStudent, listTrainers, searchStudents } from '../../src/services/trainer-service.js';
import { projectRow } from '../helpers/prisma-select-projection.js';

const TRAINER_ID = 'trainer-1';
const TRAINER_USER_ID = 'trainer-user-1';
const STORED_PHONE = '+5511988887777';
const SOCIALS_WHATSAPP = '(11) 91111-2222';
const TRAINER_PHONE = '+5511977776666';
const LINKED_AT = new Date('2026-09-01T12:00:00.000Z');

// Stored student user with its phone and socials row
function storedStudent(id, { phone = null, socials = null } = {}) {
  return {
    id,
    email: `${id}@example.com`,
    firstName: 'Aluno',
    lastName: id,
    avatarUrl: null,
    deletedAt: null,
    phone,
    socials,
  };
}

// Stored TrainerStudent link of the trainer to the given student
function storedLink(student) {
  return {
    trainerId: TRAINER_ID,
    studentId: student.id,
    createdAt: LINKED_AT,
    activeOnPlan: true,
    lastWorkoutAt: null,
    currentPrLoad: null,
    currentPrAt: null,
    student,
  };
}

// Empty answers for the adherence, protocol and billing queries listStudents runs after the roster
function useEmptyRosterExtras() {
  prisma.trainingProtocol.findMany.mockResolvedValue([]);
  prisma.workoutSession.groupBy.mockResolvedValue([]);
  prisma.studentSubscription.findMany.mockResolvedValue([]);
  prisma.subscriptionPayment.findMany.mockResolvedValue([]);
}

describe('trainer-service: listStudents exposes the stored phone of each linked student', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    s3BucketHandler.resolveUrl.mockResolvedValue(null);
    useEmptyRosterExtras();
  });

  it('should answer users.phone or null per student, never the legacy socials whatsapp', async () => {
    const links = [
      storedLink(storedStudent('with-phone', { phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } })),
      storedLink(storedStudent('socials-only', { phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } })),
      storedLink(storedStudent('junk-socials', { phone: null, socials: { whatsapp: '+55119' } })),
      storedLink(storedStudent('nothing', { phone: null, socials: null })),
    ];
    prisma.trainerStudent.findMany.mockImplementation(async (args) => projectRow(links, args));

    const result = await listStudents({ trainerId: TRAINER_ID });

    expect(result.map(({ id, phone }) => ({ id, phone }))).toEqual([
      { id: 'with-phone', phone: STORED_PHONE },
      { id: 'socials-only', phone: null },
      { id: 'junk-socials', phone: null },
      { id: 'nothing', phone: null },
    ]);
  });

  it('should always include the phone key, even when it is null', async () => {
    const links = [storedLink(storedStudent('nothing'))];
    prisma.trainerStudent.findMany.mockImplementation(async (args) => projectRow(links, args));

    const [student] = await listStudents({ trainerId: TRAINER_ID });

    expect(student).toHaveProperty('phone', null);
  });

  it('should never expose the raw socials row of the student', async () => {
    const links = [storedLink(storedStudent('socials-only', { socials: { whatsapp: SOCIALS_WHATSAPP } }))];
    prisma.trainerStudent.findMany.mockImplementation(async (args) => projectRow(links, args));

    const [student] = await listStudents({ trainerId: TRAINER_ID });

    expect(student).not.toHaveProperty('socials');
  });
});

describe('trainer-service: getLinkedStudent exposes the stored phone of the student', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    s3BucketHandler.resolveUrl.mockResolvedValue(null);
    prisma.trainer.findUnique.mockResolvedValue({ id: TRAINER_ID });
  });

  it.each([
    ['the stored phone over socials', { phone: STORED_PHONE, socials: { whatsapp: SOCIALS_WHATSAPP } }, STORED_PHONE],
    ['null when only the legacy socials whatsapp is set', { phone: null, socials: { whatsapp: SOCIALS_WHATSAPP } }, null],
    ['null without phone nor socials', { phone: null, socials: null }, null],
  ])('should answer %s', async (_label, contact, expected) => {
    const link = storedLink(storedStudent('student-1', contact));
    prisma.trainerStudent.findUnique.mockImplementation(async (args) => projectRow(link, args));

    const result = await getLinkedStudent({ trainerUserId: TRAINER_USER_ID, studentId: 'student-1' });

    expect(result).toHaveProperty('phone', expected);
    expect(result).not.toHaveProperty('socials');
  });

  it('should still throw 404 student.notLinked for a student that is not linked', async () => {
    prisma.trainerStudent.findUnique.mockResolvedValue(null);

    await expect(
      getLinkedStudent({ trainerUserId: TRAINER_USER_ID, studentId: 'stranger' }),
    ).rejects.toMatchObject({ httpStatus: 404, messageCode: 'student.notLinked' });
  });
});

describe('trainer-service: the private phone stays out of listTrainers and searchStudents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    s3BucketHandler.resolveUrl.mockResolvedValue(null);
  });

  it('should not put the trainer phone anywhere in the public trainer list', async () => {
    const trainers = [{
      id: TRAINER_ID,
      serviceMode: 'online',
      createdAt: LINKED_AT,
      deletedAt: null,
      user: {
        firstName: 'Ana',
        lastName: 'Treinadora',
        avatarUrl: null,
        phone: TRAINER_PHONE,
        address: null,
        socials: { instagram: '@ana', whatsapp: SOCIALS_WHATSAPP },
      },
    }];
    prisma.trainer.findMany.mockImplementation(async (args) => projectRow(trainers, args));

    const [trainer] = await listTrainers();

    expect(trainer).not.toHaveProperty('phone');
    expect(JSON.stringify(trainer)).not.toContain(TRAINER_PHONE);
  });

  it('should not add a phone to the student search results', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: 'student-1', email: 'student-1@example.com', firstName: 'Aluno', lastName: 'Um', avatarUrl: null, phone: STORED_PHONE },
    ]);

    const [student] = await searchStudents({ trainerId: TRAINER_ID, query: 'aluno' });

    expect(student).not.toHaveProperty('phone');
  });
});
