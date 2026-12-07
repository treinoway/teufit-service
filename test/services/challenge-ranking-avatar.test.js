import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChallengeFormat, ChallengeVisibility } from '../../src/constants/challenge.js';
import { AppearAs, CONSISTENCY_PRIVACY_TERM_VERSION } from '../../src/constants/consistency-ranking.js';
import { getConfig } from '../../src/services/consistency-config-service.js';
import {
  getChallengeRankingForTrainer,
  getChallengeRankingForStudent,
} from '../../src/services/challenge-ranking-service.js';

vi.mock('../../src/services/consistency-config-service.js', () => ({ getConfig: vi.fn() }));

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

// Stored challenge of the trainer, January 2026
function challengeRecord(overrides = {}) {
  return {
    id: CHALLENGE_ID,
    trainerId: TRAINER_ID,
    name: 'Desafio de Janeiro',
    format: ChallengeFormat.DATES,
    visibility: ChallengeVisibility.FULL,
    startDate: new Date(Date.UTC(2026, 0, 1, 12)),
    endDate: new Date(Date.UTC(2026, 0, 31, 12)),
    cancelledAt: null,
    anonymousRanking: false,
    ...overrides,
  };
}

// Stored adult user with the given avatarUrl column
function storedUser(id, firstName, avatarUrl) {
  return { id, firstName, lastName: 'Silva', avatarUrl, birthDate: new Date('1990-05-10T00:00:00Z') };
}

// Prisma stand-in: Ana 30 pts (S3 key), Bruno 20 pts (Google photo), Carla 10 pts (no photo), all shown by name
function arrangeWorld(challenge) {
  const points = [[ANA, 30], [BRUNO, 20], [CARLA, 10]];
  const users = [storedUser(ANA, 'Ana', ANA_KEY), storedUser(BRUNO, 'Bruno', GOOGLE_PHOTO), storedUser(CARLA, 'Carla', null)];
  prisma = {
    trainer: { findUnique: vi.fn().mockResolvedValue({ id: TRAINER_ID }) },
    challenge: { findUnique: vi.fn().mockResolvedValue(challenge) },
    challengeParticipant: {
      findUnique: vi.fn().mockResolvedValue({ challengeId: CHALLENGE_ID, studentId: CARLA }),
      findMany: vi.fn().mockResolvedValue(points.map(([studentId]) => ({ studentId }))),
    },
    pointTransaction: {
      groupBy: vi.fn().mockResolvedValue(points.map(([studentId, total], index) => ({
        studentId,
        _sum: { points: total },
        _min: { createdAt: new Date(`2026-01-0${index + 2}T12:00:00Z`) },
        _count: { _all: 1 },
      }))),
      findMany: vi.fn().mockResolvedValue([]),
    },
    user: { findMany: vi.fn().mockResolvedValue(users) },
    consistencyPrivacyPref: {
      findMany: vi.fn().mockResolvedValue(users.map((user) => ({
        studentId: user.id, appearAs: AppearAs.NAME, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: new Date('2026-01-01T12:00:00Z'),
      }))),
    },
  };
}

// Ranking row of a student by first name
const rowOf = (entries, firstName) => entries.find((entry) => entry.firstName === firstName);

beforeEach(() => {
  s3BucketHandler = { resolveUrl: vi.fn(fakeResolveUrl) };
  getConfig.mockResolvedValue({ timeZone: 'America/Sao_Paulo' });
});

describe('challenge-ranking-service avatars stored as S3 keys', () => {
  describe('getChallengeRankingForTrainer (/trainer/challenges/:id/ranking)', () => {
    beforeEach(() => arrangeWorld(challengeRecord()));

    it('returns the URL s3BucketHandler.resolveUrl gives for a photo stored as an S3 key', async () => {
      const entries = await getChallengeRankingForTrainer({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Ana').avatarUrl).toBe(await fakeResolveUrl(ANA_KEY));
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(ANA_KEY);
    });

    it('passes an absolute http(s) photo URL through unchanged', async () => {
      const entries = await getChallengeRankingForTrainer({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Bruno').avatarUrl).toBe(GOOGLE_PHOTO);
    });

    it('keeps null for a student without a photo', async () => {
      const entries = await getChallengeRankingForTrainer({ prisma, trainerUserId: TRAINER_USER_ID, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Carla').avatarUrl).toBeNull();
    });
  });

  describe('getChallengeRankingForStudent, dates format (/my/challenges/:id/ranking)', () => {
    beforeEach(() => arrangeWorld(challengeRecord()));

    it('returns the URL s3BucketHandler.resolveUrl gives for a peer photo stored as an S3 key', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Ana').avatarUrl).toBe(await fakeResolveUrl(ANA_KEY));
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(ANA_KEY);
    });

    it('passes an absolute http(s) photo URL through unchanged', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Bruno').avatarUrl).toBe(GOOGLE_PHOTO);
    });

    it('keeps null for a student without a photo', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Carla').avatarUrl).toBeNull();
    });

    it('keeps an anonymised peer without a photo even when the stored photo is an S3 key', async () => {
      arrangeWorld(challengeRecord({ anonymousRanking: true }));

      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(entries.find((entry) => entry.position === 1)).toMatchObject({ firstName: 'Aluno #1', avatarUrl: null });
    });
  });

  describe('getChallengeRankingForStudent, weekly format (/my/challenges/:id/ranking)', () => {
    beforeEach(() => arrangeWorld(challengeRecord({ format: ChallengeFormat.WEEKS })));

    it('returns the URL s3BucketHandler.resolveUrl gives for a peer photo stored as an S3 key', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Ana').avatarUrl).toBe(await fakeResolveUrl(ANA_KEY));
      expect(s3BucketHandler.resolveUrl).toHaveBeenCalledWith(ANA_KEY);
    });

    it('passes an absolute http(s) photo URL through unchanged', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(rowOf(entries, 'Bruno').avatarUrl).toBe(GOOGLE_PHOTO);
    });

    it('keeps null for the viewer without a photo', async () => {
      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(entries.find((entry) => entry.isMe)).toMatchObject({ firstName: 'Carla', avatarUrl: null });
    });

    it('keeps a peer who chose to appear anonymous without a photo even when the stored photo is an S3 key', async () => {
      prisma.consistencyPrivacyPref.findMany.mockResolvedValue([
        { studentId: ANA, appearAs: AppearAs.ANONYMOUS, termVersion: CONSISTENCY_PRIVACY_TERM_VERSION, acceptedAt: new Date('2026-01-01T12:00:00Z') },
      ]);

      const { entries } = await getChallengeRankingForStudent({ prisma, studentId: CARLA, challengeId: CHALLENGE_ID, s3BucketHandler, now: NOW });

      expect(entries.find((entry) => entry.position === 1).avatarUrl).toBeNull();
    });
  });
});
