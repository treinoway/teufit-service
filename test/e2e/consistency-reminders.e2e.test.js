import 'dotenv/config';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { prisma } from '../../src/db.js';
import { sendDueReminders } from '../../src/services/consistency-reminder-service.js';
import { ChallengeFormat, ChallengeParticipantMode, ChallengeVisibility } from '../../src/constants/challenge.js';
import {
  ConsistencyRemindersScope,
  DEFAULT_CONFIG,
  NotificationKind,
  NotificationRoute,
  NotificationSkipReason,
  NotificationStatus,
  Pillar,
  PushPlatform,
  WeekStatus,
} from '../../src/constants/consistency-ranking.js';
import { Roles } from '../../src/constants/roles.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;
const { Decimal } = Prisma;

// Running week of the reminders: Monday 2026-12-14, closing Sunday 2026-12-20 21:00 in São Paulo (00:00Z on the 21st)
const WEEK = new Date('2026-12-14T00:00:00.000Z');
const NEXT_WEEK = new Date('2026-12-21T00:00:00.000Z');
const SUNDAY_18H = new Date('2026-12-20T21:00:00.000Z');
const SUNDAY_18H15 = new Date('2026-12-20T21:15:00.000Z');
const SUNDAY_17H = new Date('2026-12-20T20:00:00.000Z');
// Reminder instant of a week closing Sunday at 2h: Saturday 23:00 in São Paulo, outside the window
const SATURDAY_23H = new Date('2026-12-20T02:00:00.000Z');
const MONDAY_8H = new Date('2026-12-21T11:00:00.000Z');
const MONDAY_9H = new Date('2026-12-21T12:00:00.000Z');
const MONDAY_22H = new Date('2026-12-22T01:00:00.000Z');
const LINKED_AT = new Date('2026-11-01T12:00:00.000Z');
const ALL = { scope: ConsistencyRemindersScope.ALL };

let counter = 0;

// Logger double of the job
function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

// FCM double answering each device token with the given outcome (ok by default); it never calls the real FCM
function createFcm(outcomes = {}) {
  return { send: vi.fn(async (token) => outcomes[token] ?? { ok: true }) };
}

// User row
function createUser(prefix, data = {}) {
  counter += 1;
  return prisma.user.create({ data: { email: `e2e+${prefix}-${Date.now()}-${counter}@example.com`, roles: [], ...data } });
}

// Trainer with its user, optionally admin, with the given student feature settings
async function createTrainer({ admin = false, remindersEnabled = true } = {}) {
  const user = await createUser('reminder-trainer', { firstName: 'Carla', roles: admin ? [Roles.TRAINER, Roles.ADMIN] : [Roles.TRAINER] });
  const trainer = await prisma.trainer.create({ data: { userId: user.id } });
  await prisma.consistencyRankingConfig.create({ data: { trainerId: trainer.id, remindersEnabled } });
  return trainer;
}

// Student linked to the trainer before the week, with a device token unless told otherwise
async function createStudent(trainerId, { token = `device-${counter + 1}`, firstName = 'Ana', birthDate = null } = {}) {
  const student = await createUser('reminder-student', { firstName, birthDate });
  await prisma.trainerStudent.create({ data: { trainerId, studentId: student.id, createdAt: LINKED_AT } });
  if (token) await prisma.pushToken.create({ data: { userId: student.id, token, platform: PushPlatform.ANDROID, lastSeenAt: LINKED_AT } });
  return { ...student, token };
}

// Frozen target of the running week: the student has done nothing yet, so the week is below 100%
function seedTarget(trainerId, studentId, workouts = 3) {
  return prisma.consistencyWeeklyTarget.create({ data: { trainerId, studentId, weekStart: WEEK, pillar: Pillar.WORKOUTS, expected: workouts } });
}

// Closed-week mark of the trainer for the week
function seedWeekClose(trainerId) {
  return prisma.consistencyWeekClose.create({ data: { trainerId, weekStart: WEEK, closedAt: NEXT_WEEK, studentsCount: 1 } });
}

// Stored result of the student's closed week
function seedResult(trainerId, studentId, status, score) {
  return prisma.consistencyWeeklyResult.create({
    data: { trainerId, studentId, weekStart: WEEK, status, score: score === null ? null : new Decimal(score), pillars: {}, weights: {}, closedAt: NEXT_WEEK },
  });
}

// Weekly championship whose last week is the closed one, closed by the job, with the student's frozen standing
async function seedClosedChampionship(trainerId, studentId, { name, position, average, visibility = ChallengeVisibility.FULL }) {
  const challenge = await prisma.challenge.create({
    data: {
      trainerId,
      name,
      format: ChallengeFormat.WEEKS,
      weeks: 2,
      minPodiumWeeks: 1,
      visibility,
      startDate: new Date('2026-12-07T00:00:00.000Z'),
      endDate: new Date('2026-12-20T00:00:00.000Z'),
      participantMode: ChallengeParticipantMode.EXPLICIT,
      closedAt: new Date('2026-12-21T00:10:00.000Z'),
      createdAt: LINKED_AT,
      participants: { create: [{ studentId, createdAt: LINKED_AT }] },
    },
  });
  await prisma.challengeConsistencyStanding.create({
    data: { challengeId: challenge.id, studentId, position, eligible: true, average: new Decimal(average), validWeeks: 2, weeks100: 1, streak: 1, frozenAt: NEXT_WEEK },
  });
  return challenge;
}

// Sent system notification already logged this week for the student
function seedSentLog(userId, dedupKey, weekStart = WEEK) {
  return prisma.notificationLog.create({
    data: { userId, kind: NotificationKind.WEEK_RESULT, dedupKey, system: true, weekStart, status: NotificationStatus.SENT, attempts: 1, sentAt: weekStart },
  });
}

// Log rows of the user
function logsOf(userId) {
  return prisma.notificationLog.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
}

// Messages FCM received for a device token
function messagesTo(fcm, token) {
  return fcm.send.mock.calls.filter(([to]) => to === token).map(([, message]) => message);
}

e2eDescribe('sendDueReminders', () => {
  beforeEach(async () => {
    await cleanDatabase();
  });

  it('GAM-37 sends the Sunday reminder 3 hours before the close', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id);
    await seedTarget(trainer.id, ana.id);
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_17H, ALL);
    expect(fcm.send).not.toHaveBeenCalled();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL);

    expect(messagesTo(fcm, ana.token)).toEqual([
      { title: 'Faltam 3h pra fechar a semana.', body: 'Faltam 3 treinos.', data: { kind: NotificationKind.WEEK_REMINDER, route: NotificationRoute.HOME } },
    ]);
    const [log] = await logsOf(ana.id);
    expect(log).toEqual(expect.objectContaining({
      kind: NotificationKind.WEEK_REMINDER,
      dedupKey: `${NotificationKind.WEEK_REMINDER}:2026-12-14`,
      system: true,
      status: NotificationStatus.SENT,
      attempts: 1,
    }));
    expect(log.weekStart).toEqual(WEEK);
  });

  it('GAM-37 does not remind a week without a target or paused', async () => {
    const trainer = await createTrainer();
    const noTarget = await createStudent(trainer.id);
    const paused = await createStudent(trainer.id);
    await seedTarget(trainer.id, paused.id);
    await prisma.consistencyWeekPause.create({ data: { trainerId: trainer.id, studentId: paused.id, weekStart: WEEK, reason: 'viagem' } });
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL);

    expect(fcm.send).not.toHaveBeenCalled();
    expect(await logsOf(noTarget.id)).toEqual([]);
    expect(await logsOf(paused.id)).toEqual([]);
  });

  it('GAM-38 sends the Monday result at 9', async () => {
    const trainer = await createTrainer();
    const full = await createStudent(trainer.id);
    const below = await createStudent(trainer.id);
    const neutral = await createStudent(trainer.id);
    const paused = await createStudent(trainer.id);
    await seedWeekClose(trainer.id);
    await seedResult(trainer.id, full.id, WeekStatus.VALID, 100);
    await seedResult(trainer.id, below.id, WeekStatus.VALID, 62.5);
    await seedResult(trainer.id, neutral.id, WeekStatus.NEUTRAL, null);
    await seedResult(trainer.id, paused.id, WeekStatus.PAUSED, null);
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_8H, ALL);
    expect(fcm.send).not.toHaveBeenCalled();

    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_9H, ALL);

    const route = { kind: NotificationKind.WEEK_RESULT, route: NotificationRoute.WEEK_CLOSED };
    expect(messagesTo(fcm, full.token)).toEqual([expect.objectContaining({ body: 'Semana fechada. 100% do combinado, do teu jeito.', data: route })]);
    expect(messagesTo(fcm, below.token)).toEqual([expect.objectContaining({ body: 'Semana corrida? Acontece. Segunda começa outra.', data: route })]);
    expect(messagesTo(fcm, paused.token)).toEqual([expect.objectContaining({ body: 'Semana pausada. Ela não conta no ranking e não quebra tua sequência.' })]);
    expect(messagesTo(fcm, neutral.token)).toEqual([]);
    const [log] = await logsOf(full.id);
    expect(log).toEqual(expect.objectContaining({ kind: NotificationKind.WEEK_RESULT, dedupKey: `${NotificationKind.WEEK_RESULT}:2026-12-14`, status: NotificationStatus.SENT }));
    expect(log.weekStart).toEqual(NEXT_WEEK);
  });

  it('GAM-38 waits for the closed-week mark before sending the result', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id);
    await seedResult(trainer.id, ana.id, WeekStatus.VALID, 100);
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_9H, ALL);

    expect(fcm.send).not.toHaveBeenCalled();
    expect(await logsOf(ana.id)).toEqual([]);
  });

  it('GAM-39 sends the championship result instead of the week result', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id);
    await seedWeekClose(trainer.id);
    await seedResult(trainer.id, ana.id, WeekStatus.VALID, 100);
    const verao = await seedClosedChampionship(trainer.id, ana.id, { name: 'Verão 2027', position: 2, average: '87.5' });
    await seedClosedChampionship(trainer.id, ana.id, { name: 'Virada', position: 1, average: '100' });
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_9H, ALL);

    expect(messagesTo(fcm, ana.token)).toEqual([
      expect.objectContaining({
        body: 'Verão 2027 encerrado: tu terminou em 2º, com 88%. E mais 1 campeonato encerrado.',
        data: {
          kind: NotificationKind.CHAMPIONSHIP_RESULT,
          route: `${NotificationRoute.CHAMPIONSHIP_CLOSED}/${verao.id}`,
          challengeId: verao.id,
        },
      }),
    ]);
    const logs = await logsOf(ana.id);
    expect(logs.map((log) => log.kind)).toEqual([NotificationKind.CHAMPIONSHIP_RESULT]);
  });

  it('GAM-39 hides the place and the average of a minor', async () => {
    const trainer = await createTrainer();
    const minor = await createStudent(trainer.id, { birthDate: new Date('2012-03-01T00:00:00.000Z') });
    await seedWeekClose(trainer.id);
    await seedResult(trainer.id, minor.id, WeekStatus.VALID, 100);
    await seedClosedChampionship(trainer.id, minor.id, { name: 'Verão 2027', position: 2, average: '87.5' });
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_9H, ALL);

    expect(messagesTo(fcm, minor.token)).toEqual([
      expect.objectContaining({ body: 'Verão 2027 encerrado. Tua sequência e teus selos continuam.' }),
    ]);
  });

  it('GAM-40 sends at most 2 system notifications a week and none outside 8 to 21', async () => {
    const trainer = await createTrainer();
    const capped = await createStudent(trainer.id);
    const free = await createStudent(trainer.id);
    await seedTarget(trainer.id, capped.id);
    await seedTarget(trainer.id, free.id);
    await seedSentLog(capped.id, 'week_result:2026-12-07');
    await seedSentLog(capped.id, 'championship_result:2026-12-07');
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL);

    expect(messagesTo(fcm, capped.token)).toEqual([]);
    expect(messagesTo(fcm, free.token)).toHaveLength(1);
    const cappedReminder = (await logsOf(capped.id)).find((log) => log.kind === NotificationKind.WEEK_REMINDER);
    expect(cappedReminder).toEqual(expect.objectContaining({ status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.WEEKLY_LIMIT }));

    const lateTrainer = await createTrainer();
    const late = await createStudent(lateTrainer.id);
    await prisma.consistencyScoringRule.create({
      data: {
        trainerId: lateTrainer.id,
        effectiveFrom: new Date('2026-11-02T00:00:00.000Z'),
        weights: DEFAULT_CONFIG.weights,
        activePillars: DEFAULT_CONFIG.activePillars,
        closeWeekday: 0,
        closeHour: 2,
        timeZone: DEFAULT_CONFIG.timeZone,
      },
    });
    await seedTarget(lateTrainer.id, late.id);
    await prisma.consistencyWeekClose.create({ data: { trainerId: lateTrainer.id, weekStart: WEEK, closedAt: NEXT_WEEK, studentsCount: 1 } });
    await seedResult(lateTrainer.id, late.id, WeekStatus.VALID, 100);
    const lateFcm = createFcm();

    await sendDueReminders(prisma, createLogger(), lateFcm, SATURDAY_23H, ALL);
    await sendDueReminders(prisma, createLogger(), lateFcm, MONDAY_22H, ALL);

    expect(lateFcm.send).not.toHaveBeenCalled();
    expect(await logsOf(late.id)).toEqual([]);
  });

  it('GAM-41 skips trainers with reminders off', async () => {
    const trainer = await createTrainer({ remindersEnabled: false });
    const ana = await createStudent(trainer.id);
    await seedTarget(trainer.id, ana.id);
    await seedWeekClose(trainer.id);
    await seedResult(trainer.id, ana.id, WeekStatus.VALID, 100);
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL);
    await sendDueReminders(prisma, createLogger(), fcm, MONDAY_9H, ALL);

    expect(fcm.send).not.toHaveBeenCalled();
    expect(await logsOf(ana.id)).toEqual([]);
  });

  it('GAM-42 sends each reminder once across runs and instances', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id);
    await seedTarget(trainer.id, ana.id);
    const fcm = createFcm();

    await Promise.all([
      sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL),
      sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL),
    ]);
    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H15, ALL);

    expect(messagesTo(fcm, ana.token)).toHaveLength(1);
    const logs = await logsOf(ana.id);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual(expect.objectContaining({ status: NotificationStatus.SENT, attempts: 1 }));
  });

  it('GAM-36 deletes a token refused as invalid', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id, { token: 'stale-device' });
    await seedTarget(trainer.id, ana.id);
    const fcm = createFcm({ 'stale-device': { invalidToken: true } });

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, ALL);

    expect(await prisma.pushToken.findMany({ where: { userId: ana.id } })).toEqual([]);
    const [log] = await logsOf(ana.id);
    expect(log).toEqual(expect.objectContaining({ status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.INVALID_TOKEN }));
  });

  it('GAM-45 logs a student without token as skipped', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id, { token: null });
    await seedTarget(trainer.id, ana.id);
    const fcm = createFcm();
    const logger = createLogger();

    await sendDueReminders(prisma, logger, fcm, SUNDAY_18H, ALL);

    expect(fcm.send).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    const [log] = await logsOf(ana.id);
    expect(log).toEqual(expect.objectContaining({
      kind: NotificationKind.WEEK_REMINDER,
      status: NotificationStatus.SKIPPED,
      reason: NotificationSkipReason.NO_TOKEN,
    }));
  });

  it('GAM-46 retries a transient failure within the cap', async () => {
    const trainer = await createTrainer();
    const ana = await createStudent(trainer.id);
    const bruno = await createStudent(trainer.id);
    await seedTarget(trainer.id, ana.id);
    await seedTarget(trainer.id, bruno.id);
    const down = createFcm({ [ana.token]: { transient: true }, [bruno.token]: { transient: true } });

    await sendDueReminders(prisma, createLogger(), down, SUNDAY_18H, ALL);

    const [failed] = await logsOf(ana.id);
    expect(failed).toEqual(expect.objectContaining({ status: NotificationStatus.FAILED, attempts: 1 }));

    await seedSentLog(bruno.id, 'week_result:2026-12-07');
    await seedSentLog(bruno.id, 'championship_result:2026-12-07');
    const up = createFcm();

    await sendDueReminders(prisma, createLogger(), up, SUNDAY_18H15, ALL);

    expect(messagesTo(up, ana.token)).toHaveLength(1);
    const [retried] = await logsOf(ana.id);
    expect(retried).toEqual(expect.objectContaining({ status: NotificationStatus.SENT, attempts: 2 }));
    expect(messagesTo(up, bruno.token)).toEqual([]);
    const brunoReminder = (await logsOf(bruno.id)).find((log) => log.kind === NotificationKind.WEEK_REMINDER);
    expect(brunoReminder).toEqual(expect.objectContaining({ status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.WEEKLY_LIMIT }));
  });

  it('GAM-57 sends only to students of admin trainers with the admins scope', async () => {
    const admin = await createTrainer({ admin: true });
    const regular = await createTrainer();
    const ofAdmin = await createStudent(admin.id);
    const ofRegular = await createStudent(regular.id);
    await seedTarget(admin.id, ofAdmin.id);
    await seedTarget(regular.id, ofRegular.id);
    const fcm = createFcm();

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H, { scope: ConsistencyRemindersScope.ADMINS });

    expect(messagesTo(fcm, ofAdmin.token)).toHaveLength(1);
    expect(messagesTo(fcm, ofRegular.token)).toEqual([]);
    expect(await logsOf(ofRegular.id)).toEqual([]);

    await sendDueReminders(prisma, createLogger(), fcm, SUNDAY_18H15);

    expect(messagesTo(fcm, ofRegular.token)).toHaveLength(1);
  });
});
