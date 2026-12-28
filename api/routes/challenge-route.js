import { Roles } from '../../src/constants/roles.js';
import { authenticate, requireRole } from '../middleware/auth.js';
import { prisma } from '../../src/db.js';
import s3BucketHandler from '../../src/config/s3-bucket-handler.js';
import {
  createChallenge,
  listChallenges,
  getChallenge,
  updateChallenge,
  cancelChallenge,
  deleteChallenge,
  listParticipants,
  addParticipants,
  removeParticipant,
  previewParticipants,
  listStudentChallenges,
  getStudentChallenge,
} from '../../src/services/challenge-service.js';
import {
  getChallengeRankingForTrainer,
  getChallengeRankingForStudent,
} from '../../src/services/challenge-ranking-service.js';
import { getChallengeConsistency } from '../../src/services/challenge-consistency-service.js';
import { getStudentBoard } from '../../src/services/consistency-student-board-service.js';
import { requestEarlyClose } from '../../src/services/challenge-close-service.js';
import {
  congratulate,
  getChampionshipSummary,
  markSummarySeen,
} from '../../src/services/championship-summary-service.js';
import {
  createChallengeSchema,
  listChallengesSchema,
  getChallengeSchema,
  updateChallengeSchema,
  cancelChallengeSchema,
  deleteChallengeSchema,
  getChallengeRankingSchema,
  listParticipantsSchema,
  addParticipantsSchema,
  removeParticipantSchema,
  previewParticipantsSchema,
  listMyChallengesSchema,
  getMyChallengSchema,
  getMyChallengeRankingSchema,
  closeChallengeSchema,
  getChallengeConsistencySchema,
  getChampionshipSummarySchema,
  markChampionshipSummarySeenSchema,
  congratulateChampionshipSchema,
} from '../schemas/challenge-route.schema.js';
import { getMyChallengeConsistencySchema } from '../schemas/my-consistency-ranking-route.schema.js';
import { CollaboratorArea, CollaboratorLevel } from '../../src/constants/collaborator.js';

// Collaborators acting in the owner's account reach these routes through this area.
const COLLABORATOR_CONFIG = Object.freeze({ collaboratorArea: CollaboratorArea.CHALLENGES });
// Reads sent as POST (previewing participants; marking the summary seen, which the web fires on its own at first visit): view is enough and nothing is logged.
const COLLABORATOR_READ_CONFIG = Object.freeze({ ...COLLABORATOR_CONFIG, collaboratorLevel: CollaboratorLevel.VIEW });

export async function challengeRoutes(fastify) {
  // ─── Trainer: CRUD ────────────────────────────────────────────────────────

  fastify.post(
    '/trainer/challenges',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: createChallengeSchema,
    },
    async (request, reply) => {
      const challenge = await createChallenge({
        prisma,
        trainerUserId: request.user.id,
        data: request.body,
      });
      return reply.status(201).send(challenge);
    },
  );

  fastify.get(
    '/trainer/challenges',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: listChallengesSchema,
    },
    async (request, reply) => {
      const challenges = await listChallenges({
        prisma,
        trainerUserId: request.user.id,
        status: request.query.status ?? null,
        s3BucketHandler,
      });
      return reply.send(challenges);
    },
  );

  fastify.get(
    '/trainer/challenges/:id',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: getChallengeSchema,
    },
    async (request, reply) => {
      const challenge = await getChallenge({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
      });
      return reply.send(challenge);
    },
  );

  fastify.patch(
    '/trainer/challenges/:id',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: updateChallengeSchema,
    },
    async (request, reply) => {
      const challenge = await updateChallenge({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
        data: request.body,
      });
      return reply.send(challenge);
    },
  );

  fastify.post(
    '/trainer/challenges/:id/cancel',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: cancelChallengeSchema,
    },
    async (request, reply) => {
      const challenge = await cancelChallenge({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
      });
      return reply.send(challenge);
    },
  );

  fastify.delete(
    '/trainer/challenges/:id',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: deleteChallengeSchema,
    },
    async (request, reply) => {
      await deleteChallenge({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
      });
      return reply.status(204).send();
    },
  );

  fastify.post(
    '/trainer/challenges/:id/close',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: closeChallengeSchema,
    },
    async (request, reply) => {
      const { closesAt } = await requestEarlyClose(prisma, request.user.id, request.params.id);
      const challenge = await getChallenge({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
      });
      return reply.send({ ...challenge, closesAt });
    },
  );

  fastify.get(
    '/trainer/challenges/:id/consistency',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: getChallengeConsistencySchema,
    },
    async (request, reply) => {
      const standings = await getChallengeConsistency(prisma, request.user.id, request.params.id);
      return reply.send(standings);
    },
  );

  fastify.get(
    '/trainer/challenges/:id/summary',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: getChampionshipSummarySchema,
    },
    async (request, reply) => reply.send(await getChampionshipSummary(prisma, request.user.id, request.params.id)),
  );

  fastify.post(
    '/trainer/challenges/:id/summary/seen',
    {
      config: COLLABORATOR_READ_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: markChampionshipSummarySeenSchema,
    },
    async (request, reply) => reply.send(await markSummarySeen(prisma, request.user.id, request.params.id)),
  );

  fastify.post(
    '/trainer/challenges/:id/congratulations',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: congratulateChampionshipSchema,
    },
    async (request, reply) => {
      const result = await congratulate(prisma, fastify.fcm, request.user.id, request.params.id, request.body);
      return reply.send(result);
    },
  );

  // ─── Trainer: ranking + participants ──────────────────────────────────────

  fastify.get(
    '/trainer/challenges/:id/ranking',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: getChallengeRankingSchema,
    },
    async (request, reply) => {
      const ranking = await getChallengeRankingForTrainer({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
        s3BucketHandler,
      });
      return reply.send(ranking);
    },
  );

  fastify.get(
    '/trainer/challenges/:id/participants',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: listParticipantsSchema,
    },
    async (request, reply) => {
      const participants = await listParticipants({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
        s3BucketHandler,
      });
      return reply.send(participants);
    },
  );

  fastify.post(
    '/trainer/challenges/:id/participants',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: addParticipantsSchema,
    },
    async (request, reply) => {
      const result = await addParticipants({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
        studentIds: request.body.studentIds,
      });
      return reply.send(result);
    },
  );

  fastify.delete(
    '/trainer/challenges/:id/participants/:studentId',
    {
      config: COLLABORATOR_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: removeParticipantSchema,
    },
    async (request, reply) => {
      await removeParticipant({
        prisma,
        trainerUserId: request.user.id,
        challengeId: request.params.id,
        studentId: request.params.studentId,
      });
      return reply.status(204).send();
    },
  );

  // ─── Trainer: preview participants ────────────────────────────────────────

  fastify.post(
    '/trainer/challenges/preview-participants',
    {
      config: COLLABORATOR_READ_CONFIG,
      preHandler: [authenticate, requireRole(Roles.TRAINER)],
      schema: previewParticipantsSchema,
    },
    async (request, reply) => {
      const studentIds = await previewParticipants({
        prisma,
        trainerUserId: request.user.id,
        mode: request.body.mode,
        filter: request.body.filter ?? null,
        studentIds: request.body.studentIds ?? null,
      });
      return reply.send({ studentIds, count: studentIds.length });
    },
  );

  // ─── Student: challenges ──────────────────────────────────────────────────

  fastify.get(
    '/my/challenges',
    {
      preHandler: [authenticate],
      schema: listMyChallengesSchema,
    },
    async (request, reply) => {
      const challenges = await listStudentChallenges({
        prisma,
        studentId: request.user.id,
        trainerId: request.query.trainerId ?? null,
        status: request.query.status ?? null,
        format: request.query.format ?? null,
      });
      return reply.send(challenges);
    },
  );

  fastify.get(
    '/my/challenges/:id',
    {
      preHandler: [authenticate],
      schema: getMyChallengSchema,
    },
    async (request, reply) => {
      const challenge = await getStudentChallenge({
        prisma,
        studentId: request.user.id,
        challengeId: request.params.id,
      });
      return reply.send(challenge);
    },
  );

  fastify.get(
    '/my/challenges/:id/ranking',
    {
      preHandler: [authenticate],
      schema: getMyChallengeRankingSchema,
    },
    async (request, reply) => {
      const result = await getChallengeRankingForStudent({
        prisma,
        studentId: request.user.id,
        challengeId: request.params.id,
        s3BucketHandler,
      });
      return reply.send(result);
    },
  );

  fastify.get(
    '/my/challenges/:id/consistency',
    {
      preHandler: [authenticate],
      schema: getMyChallengeConsistencySchema,
    },
    async (request, reply) => {
      const board = await getStudentBoard(prisma, request.user.id, request.params.id, { page: request.query.page, s3BucketHandler });
      return reply.send(board);
    },
  );
}
