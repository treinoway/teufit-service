/**
 * Platform billing cron job — ends trials, the beta, cancelled periods and past-due graces, deletes abandoned
 * checkouts at Asaas and sends the billing emails (trial ending, beta ending, payment failed, downgraded).
 *
 * Schedule: every hour at minute 7, UTC (every step is driven by "due" rows, so a late or missed tick catches up).
 * Enabled: (NODE_ENV=production AND PLATFORM_BILLING_ENABLED=true|admins) OR ENABLE_PLATFORM_BILLING_CRON=true.
 *          The job itself does nothing while PLATFORM_BILLING_ENABLED is off, and only acts on admin trainers with admins.
 * Safe with multiple instances: the job takes a DB advisory lock and emails are claimed through a unique key.
 * Ticks of one process never overlap: a tick that starts while the previous one still runs is skipped.
 */

import cron from 'node-cron';
import { runPlatformBillingJob } from '../services/platform-billing-service.js';

const PLATFORM_BILLING_CRON_EXPRESSION = '7 * * * *';

/**
 * Schedules the hourly platform billing tick.
 * @param {import('@prisma/client').PrismaClient} prisma
 * @param {object} logger - Fastify logger (or compatible pino instance)
 * @param {{ asaasConfig: object, httpClient: Function, emailHandler: object }} dependencies - Asaas access and the email handler
 * @returns {import('node-cron').ScheduledTask}
 */
export function startPlatformBillingCron(prisma, logger, { asaasConfig, httpClient, emailHandler }) {
  let tickRunning = false;
  return cron.schedule(
    PLATFORM_BILLING_CRON_EXPRESSION,
    async () => {
      if (tickRunning) {
        logger.warn('[cron:platform-billing] previous tick still running; tick skipped');
        return;
      }
      tickRunning = true;
      try {
        const summary = await runPlatformBillingJob(prisma, { now: new Date(), asaasConfig, httpClient, emailHandler, logger });
        if (summary) logger.info(summary, '[cron:platform-billing] finished');
      } catch (err) {
        logger.error({ err }, '[cron:platform-billing] failed');
      } finally {
        tickRunning = false;
      }
    },
    { timezone: 'UTC' },
  );
}
