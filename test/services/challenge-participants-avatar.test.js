import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChallengeFormat, ChallengeParticipantMode } from '../../src/constants/challenge.js';
import { listChallenges, listParticipants } from '../../src/services/challenge-service.js';

const TRAINER_ID = 'trainer-record-uuid';
const TRAINER_USER_ID = 'trainer-user-uuid';
const CHALLENGE_ID = 'challenge-uuid-1';
const ANA = 'student-ana';
const BRUNO = 'student-bruno';
const CARLA = 'student-carla';
const NOW = new Date('2026-01-21T15:00:00Z');

const ANA_KEY = 'avatars/ana/photo.jpg';
const GOOGLE_PHOTO = 'https://lh3.googleusercontent.com/a/bruno-photo';

let prisma;
let s3BucketHandler;

// Stand-in for s3BucketHandler.resolveUrl: null stays null, a full URL passes through, an S3 key becomes a signed URL
async function fakeResolveUrl(storedValue) {
  if (!storedValue) return null;
  if (storedValue.startsWith('http://') || storedValue.startsWith('https://')) return storedValue;
  return `https://signed.example/${storedValue}?sig=test`;
}

// Stored dates-format challenge of the trainer, January 2026
function challengeRecord() {
  return {
    id: CHALLENGE_ID,
    trainerId: TRAINER_ID,
    name: 'Desafio de Janeiro',
    format: ChallengeFormat.DATES,
    startDate: new Date(Date.UTC(2026, 0, 1, 12)),
    endDate: new Date(Date.UTC(2026, 0, 31, 12)),
    cancelledAt: null,
    closedAt: null,
    participantMode: ChallengeParticipantMode.EXPLICIT,
    filterCriteria: null,
    anonymousRanking: false,
  };
}

// Participants Ana (S3 key), Bruno (Google photo) and Carla (no photo) with their stored avatarUrl column
const STORED_PARTICIPANTS = [
  { studentId: ANA, firstName: 'Ana', lastName: 'Souza', avatarUrl: ANA_KEY },
  { studentId: BRUNO, firstName: 'Bruno', lastName: 'Costa', avatarUrl: GOOGLE_PHOTO },
  { studentId: CARLA, firstName: 'Carla', lastName: 'Lima', avatarUrl: null },
];

// Prisma stand-in serving the participant list (findMany with student) and the preview (raw SQL rows)
function arrangeWorld() {
  const challenge = challengeRecord();
  prisma = {
    trainer: { findUnique: vi.fn().mockResolvedValue({ id: TRAINER_ID }) },
    challenge: {
      findUnique: vi.fn().mockResolvedValue(challenge),
      findMany: vi.fn().mockResolvedValue([{ ...challenge, _count: { participants: STORED_PARTICIPANTS.length } }]),
    },
    challengeParticipant: {
      findMany: vi.fn().mockResolvedValue(STORED_PARTICIPANTS.map(({ studentId, firstName, lastName, avatarUrl }, index) => ({
        id: `participant-${index}`,
        challengeId: CHALLENGE_ID,
        studentId,
        createdAt: new Date(`2026-01-0${index + 1}T12:00:00Z`),
        student: { id: studentId, firstName, lastName, avatarUrl },
      }))),
    },
    consistencyRankingConfig: { findUnique: vi.fn().mockResolvedValue(null) },
    $queryRaw: vi.fn().mockResolvedValue(STORED_PARTICIPANTS.map((participant) => ({ challengeId: CHALLENGE_ID, ...participant }))),
  };
}

// Row of a student by id
const rowOf = (rows, studentId) => rows.find((row) => row.studentId === studentId);

beforeEach(() => {
  s3BucketHandler = { resolveUrl: vi.fn(fakeResolveUrl) };
  arrangeWorld();
});

describe('challenge-service participant avatars stored as S3 keys', () => {
  describe('listParticipants (/trainer/challenges/:id/participants)', () => {
    it('returns the URL s3BucketHandler.resolveUrl gives for a photo stored as an S3 key', async () => {
      const participants = await listParticipants({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler });

      expect(rowOf(participants, ANA).avatarUrl).toBe(await fakeResolveUrl(ANA_KEY));
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(ANA_KEY);
    });

    it('passes an absolute http(s) photo URL through unchanged', async () => {
      const participants = await listParticipants({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler });

      expect(rowOf(participants, BRUNO).avatarUrl).toBe(GOOGLE_PHOTO);
    });

    it('keeps null for a participant without a photo', async () => {
      const participants = await listParticipants({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler });

      expect(rowOf(participants, CARLA).avatarUrl).toBeNull();
    });
  });

  describe('listChallenges participantsPreview (/trainer/challenges)', () => {
    it('returns the URL s3BucketHandler.resolveUrl gives for a photo stored as an S3 key', async () => {
      const [challenge] = await listChallenges({ prisma, trainerUserId: TRAINER_USER_ID, s3BucketHandler, now: NOW });

      expect(rowOf(challenge.participantsPreview, ANA).avatarUrl).toBe(await fakeResolveUrl(ANA_KEY));
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(ANA_KEY);
    });

    it('passes an absolute http(s) photo URL through unchanged', async () => {
      const [challenge] = await listChallenges({ prisma, trainerUserId: TRAINER_USER_ID, s3BucketHandler, now: NOW });

      expect(rowOf(challenge.participantsPreview, BRUNO).avatarUrl).toBe(GOOGLE_PHOTO);
    });

    it('keeps null for a participant without a photo', async () => {
      const [challenge] = await listChallenges({ prisma, trainerUserId: TRAINER_USER_ID, s3BucketHandler, now: NOW });

      expect(rowOf(challenge.participantsPreview, CARLA).avatarUrl).toBeNull();
    });
  });
});
