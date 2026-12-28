/**
 * Sunday reminder, Monday result and championship end message of the consistency ranking, sent by the 15-minute job (GAM-37 to GAM-42, GAM-45 to GAM-47, GAM-54, GAM-57).
 */

import { ChallengeFormat } from '../constants/challenge.js';
import {
  ConsistencyRemindersScope,
  DEFAULT_REMINDERS_SCOPE,
  MAX_SYSTEM_NOTIFICATIONS_PER_WEEK,
  NOTIFICATION_WINDOW,
  NotificationKind,
  NotificationSkipReason,
  NotificationStatus,
  REMINDER_HOURS_BEFORE_CLOSE,
  WEEK_RESULT_HOUR,
  WeekStatus,
} from '../constants/consistency-ranking.js';
import { Roles } from '../constants/roles.js';
import { isMinor } from '../helpers/consistency-anonymize.js';
import { championshipResultText, reminderText, weekResultText } from '../helpers/consistency-messages.js';
import { weekBounds, weekStartFor } from '../helpers/consistency-week.js';
import { civilDateInTimeZone, formatDateOnly, zonedWallClockToInstant } from '../helpers/date-helpers.js';
import { getConfig, ruleForWeek } from './consistency-config-service.js';
import { evaluateRunningWeek } from './consistency-standings-service.js';
import { weekBlockOf } from './consistency-student-overview-service.js';
import { deleteInvalid, tokensFor } from './push-token-service.js';

const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 24 * MS_PER_HOUR;
const MS_PER_WEEK = 7 * MS_PER_DAY;
const DAYS_TO_SUNDAY = 6;
const FULL_SCORE = 100;

// Midnight-UTC Date of a civil date, matching @db.Date columns
function dbDateOf({ year, month, day }) {
  return new Date(Date.UTC(year, month - 1, day));
}

// Whether two civil dates are the same day
function sameDay(a, b) {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

// Whether the instant falls between 8h and 21h on the trainer's wall clock (GAM-40)
function insideWindow(now, timeZone) {
  const today = civilDateInTimeZone(now, timeZone);
  const opens = zonedWallClockToInstant(today, timeZone, NOTIFICATION_WINDOW.startHour);
  const closes = zonedWallClockToInstant(today, timeZone, NOTIFICATION_WINDOW.endHour);
  return now.getTime() >= opens.getTime() && now.getTime() <= closes.getTime();
}

// Active student links grouped by trainer; with the admins scope, only trainers whose user holds the admin role (GAM-57)
async function linksByTrainer(prisma, scope) {
  const adminsOnly = scope === ConsistencyRemindersScope.ADMINS;
  const links = await prisma.trainerStudent.findMany({
    where: { activeOnPlan: true, ...(adminsOnly ? { trainer: { user: { roles: { has: Roles.ADMIN } } } } : {}) },
    select: { trainerId: true, studentId: true, createdAt: true },
  });
  const byTrainer = new Map();
  for (const link of links) byTrainer.set(link.trainerId, [...(byTrainer.get(link.trainerId) ?? []), link]);
  return byTrainer;
}

// Sent system notifications of the student in the week, besides the one being sent
function sentThisWeek(prisma, userId, weekStartDate, dedupKey) {
  return prisma.notificationLog.count({
    where: { userId, system: true, weekStart: weekStartDate, status: NotificationStatus.SENT, dedupKey: { not: dedupKey } },
  });
}

// Writes the notification row before sending; true when this run owns it (new row, or a transient failure to retry) (GAM-42, GAM-46)
async function claim(prisma, { userId, kind, dedupKey, weekStartDate }, status = NotificationStatus.PENDING, reason = null) {
  const created = await prisma.notificationLog.createMany({
    data: [{ userId, kind, dedupKey, system: true, weekStart: weekStartDate, status, reason }],
    skipDuplicates: true,
  });
  if (created.count === 1) return true;
  const retried = await prisma.notificationLog.updateMany({
    where: { userId, dedupKey, status: NotificationStatus.FAILED },
    data: { status, reason },
  });
  return retried.count === 1;
}

// Final status of the claimed row
function finish(prisma, { userId, dedupKey }, { status, reason = null, sentAt = null }) {
  return prisma.notificationLog.updateMany({
    where: { userId, dedupKey },
    data: { status, reason, sentAt, attempts: { increment: 1 } },
  });
}

// Sends the message to every device of the student: sent if one took it, failed on a transient error, else skipped with every token invalid (GAM-36, GAM-46)
async function sendToDevices(prisma, fcm, tokens, message, now) {
  const outcomes = [];
  for (const token of tokens) {
    const outcome = await fcm.send(token, message);
    if (outcome.invalidToken) await deleteInvalid(prisma, token);
    outcomes.push(outcome);
  }
  if (outcomes.some((outcome) => outcome.ok)) return { status: NotificationStatus.SENT, sentAt: now };
  if (outcomes.some((outcome) => outcome.transient)) return { status: NotificationStatus.FAILED };
  return { status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.INVALID_TOKEN };
}

// Logs, then sends one system notification once per student and key, within the weekly limit (GAM-40, GAM-42, GAM-45)
async function deliver(prisma, fcm, notification, now) {
  const { userId, weekStartDate, dedupKey, message } = notification;
  if (await sentThisWeek(prisma, userId, weekStartDate, dedupKey) >= MAX_SYSTEM_NOTIFICATIONS_PER_WEEK) {
    await claim(prisma, notification, NotificationStatus.SKIPPED, NotificationSkipReason.WEEKLY_LIMIT);
    return;
  }
  if (!(await claim(prisma, notification))) return;
  const tokens = (await tokensFor(prisma, [userId])).get(userId) ?? [];
  const outcome = tokens.length === 0
    ? { status: NotificationStatus.SKIPPED, reason: NotificationSkipReason.NO_TOKEN }
    : await sendToDevices(prisma, fcm, tokens, message, now);
  await finish(prisma, notification, outcome);
}

// Sunday reminder to each student whose running week has a target, is not paused and is below 100%, 3 hours before the close (GAM-37)
async function sendWeekReminders(prisma, fcm, trainerId, links, { weekStart, now }) {
  const rule = await ruleForWeek(prisma, trainerId, weekStart);
  const closesAt = weekBounds(weekStart, rule).closeInstant;
  const remindFrom = closesAt.getTime() - REMINDER_HOURS_BEFORE_CLOSE * MS_PER_HOUR;
  if (now.getTime() < remindFrom || now.getTime() >= closesAt.getTime()) return;
  const weekStartDate = dbDateOf(weekStart);
  const outcomes = await evaluateRunningWeek(prisma, trainerId, weekStartDate, links);
  for (const link of links) {
    const outcome = outcomes.get(link.studentId);
    if (outcome?.status !== WeekStatus.VALID) continue;
    const block = weekBlockOf(outcome, rule, closesAt);
    const message = block.score !== null && block.score < FULL_SCORE ? reminderText(block.pillars) : null;
    if (!message) continue;
    const dedupKey = `${NotificationKind.WEEK_REMINDER}:${formatDateOnly(weekStartDate)}`;
    await deliver(prisma, fcm, { userId: link.studentId, kind: NotificationKind.WEEK_REMINDER, dedupKey, weekStartDate, message }, now);
  }
}

// Weekly championships of the student that closed with the week (last Monday = the week), never cancelled ones, by name (GAM-39, GAM-50)
function championshipsClosedWith(prisma, studentId, closedWeekDate) {
  return prisma.challenge.findMany({
    where: {
      format: ChallengeFormat.WEEKS,
      cancelledAt: null,
      closedAt: { not: null },
      endDate: new Date(closedWeekDate.getTime() + DAYS_TO_SUNDAY * MS_PER_DAY),
      participants: { some: { studentId } },
    },
    orderBy: { name: 'asc' },
  });
}

// Championship end message of the first closed championship, with its visibility and the minors rule (GAM-39, GAM-54)
async function championshipMessageOf(prisma, student, closed, now) {
  const [first] = closed;
  const [standing, config] = await Promise.all([
    prisma.challengeConsistencyStanding.findUnique({ where: { challengeId_studentId: { challengeId: first.id, studentId: student.id } } }),
    getConfig(prisma, first.trainerId, now),
  ]);
  const minor = isMinor(student.birthDate ?? null, civilDateInTimeZone(now, config.timeZone));
  const figures = {
    challengeId: first.id,
    name: first.name,
    position: standing?.eligible ? standing.position : null,
    average: standing?.eligible ? standing.average : null,
  };
  return championshipResultText(figures, { visibility: first.visibility, minor, othersCount: closed.length - 1 });
}

// Monday message of a closed week: the championship end when one closed with it, else the week result (GAM-38, GAM-39, GAM-47)
async function resultMessageOf(prisma, row, students, now) {
  const closed = await championshipsClosedWith(prisma, row.studentId, row.weekStart);
  if (closed.length > 0) return championshipMessageOf(prisma, students.get(row.studentId) ?? { id: row.studentId }, closed, now);
  return weekResultText(row);
}

// Monday 9h result of the week closed before the running one, once the close marked it (GAM-38, GAM-39)
async function sendWeekResults(prisma, fcm, trainerId, links, { weekStart, timeZone, now }) {
  if (!sameDay(civilDateInTimeZone(now, timeZone), weekStart)) return;
  if (now.getTime() < zonedWallClockToInstant(weekStart, timeZone, WEEK_RESULT_HOUR).getTime()) return;
  const weekStartDate = dbDateOf(weekStart);
  const closedWeekDate = new Date(weekStartDate.getTime() - MS_PER_WEEK);
  const mark = await prisma.consistencyWeekClose.findUnique({ where: { trainerId_weekStart: { trainerId, weekStart: closedWeekDate } } });
  if (!mark) return;
  const studentIds = links.map((link) => link.studentId);
  const [rows, users] = await Promise.all([
    prisma.consistencyWeeklyResult.findMany({ where: { trainerId, weekStart: closedWeekDate, studentId: { in: studentIds } } }),
    prisma.user.findMany({ where: { id: { in: studentIds } }, select: { id: true, birthDate: true } }),
  ]);
  const students = new Map(users.map((user) => [user.id, user]));
  for (const row of rows) {
    const message = await resultMessageOf(prisma, row, students, now);
    if (!message) continue;
    const dedupKey = `${message.data.kind}:${formatDateOnly(closedWeekDate)}`;
    await deliver(prisma, fcm, { userId: row.studentId, kind: message.data.kind, dedupKey, weekStartDate, message }, now);
  }
}

// Reminders and results of one trainer's students, inside the trainer's window and only with "Lembretes para o aluno" on (GAM-40, GAM-41)
async function remindTrainer(prisma, fcm, trainerId, links, now) {
  const config = await getConfig(prisma, trainerId, now);
  if (!config.remindersEnabled || !insideWindow(now, config.timeZone)) return;
  const context = { weekStart: weekStartFor(now, config.timeZone), timeZone: config.timeZone, now };
  await sendWeekReminders(prisma, fcm, trainerId, links, context);
  await sendWeekResults(prisma, fcm, trainerId, links, context);
}

/**
 * Sends the due Sunday reminders, Monday results and championship end messages of every trainer in scope; a failing trainer is logged and retried on the next run.
 *
 * @param {object} prisma
 * @param {{ info: Function, error: Function }} logger
 * @param {{ send: Function }} fcm - createFcmClient output
 * @param {Date} [now]
 * @param {{ scope?: string }} [options] - one of ConsistencyRemindersScope; "all" by default (AD-078)
 * @returns {Promise<void>}
 */
export async function sendDueReminders(prisma, logger, fcm, now = new Date(), { scope = DEFAULT_REMINDERS_SCOPE } = {}) {
  for (const [trainerId, links] of await linksByTrainer(prisma, scope)) {
    try {
      await remindTrainer(prisma, fcm, trainerId, links, now);
    } catch (err) {
      logger.error({ trainerId, err }, `[consistency-reminders] failed to send the reminders of trainer ${trainerId}`);
    }
  }
}
