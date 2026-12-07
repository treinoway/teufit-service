import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { client: 'app-prisma' } }));
vi.mock('../../src/config/s3-bucket-handler.js', () => ({ default: { client: 's3-bucket-handler' } }));
vi.mock('../../src/services/challenge-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listChallenges: vi.fn(),
  listParticipants: vi.fn(),
}));
vi.mock('../../src/services/challenge-ranking-service.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getChallengeRankingForTrainer: vi.fn(),
  getChallengeRankingForStudent: vi.fn(),
}));

import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { listChallenges, listParticipants } from '../../src/services/challenge-service.js';
import { getChallengeRankingForTrainer, getChallengeRankingForStudent } from '../../src/services/challenge-ranking-service.js';

const USER_ID = '1b2c3d4e-5f60-4718-89ab-cdef01234567';
const USER_EMAIL = 'trainer@example.com';
const CHALLENGE_ID = '5f2e1d3c-4b6a-4789-9abc-def012345678';

describe('challenge-route.js hands s3BucketHandler to the services that return avatarUrl', () => {
  let app;

  const auth = (roles) => ({
    authorization: `Bearer ${app.jwt.sign({ sub: USER_ID, email: USER_EMAIL, roles, status: UserStatus.ACTIVE })}`,
  });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    listChallenges.mockResolvedValue([]);
    listParticipants.mockResolvedValue([]);
    getChallengeRankingForTrainer.mockResolvedValue([]);
    getChallengeRankingForStudent.mockResolvedValue({ entries: [], myPosition: null, myPoints: 0 });
  });

  it('GET /trainer/challenges passes s3BucketHandler to listChallenges', async () => {
    await app.inject({ method: 'GET', url: '/trainer/challenges', headers: auth([Roles.TRAINER]) });

    expect(listChallenges).toHaveBeenCalledWith(expect.objectContaining({ s3BucketHandler }));
  });

  it('GET /trainer/challenges/:id/participants passes s3BucketHandler to listParticipants', async () => {
    await app.inject({ method: 'GET', url: `/trainer/challenges/${CHALLENGE_ID}/participants`, headers: auth([Roles.TRAINER]) });

    expect(listParticipants).toHaveBeenCalledWith(expect.objectContaining({ s3BucketHandler }));
  });

  it('GET /trainer/challenges/:id/ranking passes s3BucketHandler to getChallengeRankingForTrainer', async () => {
    await app.inject({ method: 'GET', url: `/trainer/challenges/${CHALLENGE_ID}/ranking`, headers: auth([Roles.TRAINER]) });

    expect(getChallengeRankingForTrainer).toHaveBeenCalledWith(expect.objectContaining({ s3BucketHandler }));
  });

  it('GET /my/challenges/:id/ranking passes s3BucketHandler to getChallengeRankingForStudent', async () => {
    await app.inject({ method: 'GET', url: `/my/challenges/${CHALLENGE_ID}/ranking`, headers: auth([]) });

    expect(getChallengeRankingForStudent).toHaveBeenCalledWith(expect.objectContaining({ s3BucketHandler }));
  });
});
