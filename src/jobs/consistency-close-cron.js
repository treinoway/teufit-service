/**
 * Consistency ranking close cron job — prepares the current week, closes finished weeks, closes the weekly championships whose last week closed,
 * then, only with ENABLE_PUSH and the FCM service account, sends the due reminders and results (F4).
 *
 * Schedule: every 15 minutes, UTC (each trainer's week ends at their own local midnight,
 * so closing is driven by "due" weeks, not by a single clock time).
 * Enabled: NODE_ENV=production OR ENABLE_CONSISTENCY_RANKING_CRON=true.
 *          Intentionally disabled in test runs and local dev by default.
 */

import cron from 'node-cron';
import config from '../../config/index.js';
import { closeDueChallenges } from '../services/challenge-close-service.js';
import { closeDueWeeks, prepareCurrentWeek } from '../services/consistency-close-service.js';
import { sendDueReminders } from '../services/consistency-reminder-service.js';
import { createFcmClient } from '../services/push/fcm-client.js';

const CONSISTENCY_CLOSE_CRON_EXPRESSION = '*/15 * * * *';

// Sends the due reminders when ENABLE_PUSH is on and the FCM service account is configured, read at tick time (GAM-42)
async function sendRemindersIfEnabled(prisma, logger, fcmHolder, now) {
  if (!config.push.enabled) return;
  fcmHolder.client ??= createFcmClient(config.push);
  if (!fcmHolder.client) {
    logger.warn('[cron:consistency-close] ENABLE_PUSH is on but the FCM service account is missing; reminders skipped');
    return;
  }
  await sendDueReminders(prisma, logger, fcmHolder.client, now, { scope: config.consistencyReminders.scope });
}

/**
 * Schedules the 15-minute prepare, close and remind tick.
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {object} logger - Fastify logger (or compatible pino instance)
 * @returns {import('node-cron').ScheduledTask}
 */
export function startConsistencyCloseCron(prisma, logger) {
  const fcmHolder = { client: null };
  return cron.schedule(
    CONSISTENCY_CLOSE_CRON_EXPRESSION,
    async () => {
      const now = new Date();
      try {
        await prepareCurrentWeek(prisma, now, logger);
      } catch (err) {
        logger.error({ err }, '[cron:consistency-close] prepareCurrentWeek failed');
      }
      try {
        await closeDueWeeks(prisma, logger, now);
      } catch (err) {
        logger.error({ err }, '[cron:consistency-close] closeDueWeeks failed');
      }
      try {
        await closeDueChallenges(prisma, logger, now);
      } catch (err) {
        logger.error({ err }, '[cron:consistency-close] closeDueChallenges failed');
      }
      try {
        await sendRemindersIfEnabled(prisma, logger, fcmHolder, now);
      } catch (err) {
        logger.error({ err }, '[cron:consistency-close] sendDueReminders failed');
      }
    },
    { timezone: 'UTC' },
  );
}
