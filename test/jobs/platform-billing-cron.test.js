import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node-cron', () => ({ default: { schedule: vi.fn() } }));
vi.mock('../../src/services/platform-billing-service.js', () => ({ runPlatformBillingJob: vi.fn() }));

import cron from 'node-cron';
import { startPlatformBillingCron } from '../../src/jobs/platform-billing-cron.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import { createBillingEmailHandler, createLogger } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake } from '../helpers/stripe-billing-fixtures.js';

const HOURLY_AT_MINUTE_7 = '7 * * * *';
const UTC = 'UTC';
const TICK_TIME = new Date('2027-03-15T15:07:00.000Z');
const SUMMARY = Object.freeze({ trialsEnded: 1, betaEnded: 0 });

const prisma = { marker: 'prisma' };

// Runs the function the job registered with node-cron, as the scheduler would on a tick.
function runScheduledTick() {
  const [, tick] = cron.schedule.mock.calls[0];
  return tick();
}

describe('startPlatformBillingCron', () => {
  let logger;
  let dependencies;

  beforeEach(() => {
    logger = createLogger();
    dependencies = { stripe: createStripeFake(), emailHandler: createBillingEmailHandler() };
    runPlatformBillingJob.mockResolvedValue(SUMMARY);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should schedule the tick every hour at minute 7 in UTC', () => {
    startPlatformBillingCron(prisma, logger, dependencies);

    expect(cron.schedule).toHaveBeenCalledOnce();
    expect(cron.schedule).toHaveBeenCalledWith(HOURLY_AT_MINUTE_7, expect.any(Function), { timezone: UTC });
  });

  it('should return the scheduled task', () => {
    const task = { stop: vi.fn() };
    cron.schedule.mockReturnValue(task);

    expect(startPlatformBillingCron(prisma, logger, dependencies)).toBe(task);
  });

  it('should not run the job before the first tick', () => {
    startPlatformBillingCron(prisma, logger, dependencies);

    expect(runPlatformBillingJob).not.toHaveBeenCalled();
  });

  it('should run the billing job with the current time and the injected dependencies on a tick', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TICK_TIME);
    startPlatformBillingCron(prisma, logger, dependencies);

    await runScheduledTick();

    expect(runPlatformBillingJob).toHaveBeenCalledOnce();
    expect(runPlatformBillingJob).toHaveBeenCalledWith(prisma, { now: TICK_TIME, ...dependencies, logger });
  });

  it('should log the summary of a finished run', async () => {
    startPlatformBillingCron(prisma, logger, dependencies);

    await runScheduledTick();

    expect(logger.info).toHaveBeenCalledWith(SUMMARY, expect.any(String));
  });

  it('should log nothing when the job did not run (billing off or lock held elsewhere)', async () => {
    runPlatformBillingJob.mockResolvedValue(null);
    startPlatformBillingCron(prisma, logger, dependencies);

    await runScheduledTick();

    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('should log and swallow a failure of the job so the scheduler keeps running', async () => {
    const failure = new TypeError('db down');
    runPlatformBillingJob.mockRejectedValue(failure);
    startPlatformBillingCron(prisma, logger, dependencies);

    await expect(runScheduledTick()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith({ err: failure }, expect.any(String));
  });

  it('should run again on the tick after a failure', async () => {
    runPlatformBillingJob.mockRejectedValueOnce(new TypeError('db down'));
    startPlatformBillingCron(prisma, logger, dependencies);

    await runScheduledTick();
    await runScheduledTick();

    expect(runPlatformBillingJob).toHaveBeenCalledTimes(2);
  });

  it('should skip a tick that starts while the previous one is still running', async () => {
    let finishFirstRun;
    runPlatformBillingJob.mockReturnValueOnce(
      new Promise((resolve) => {
        finishFirstRun = resolve;
      }),
    );
    startPlatformBillingCron(prisma, logger, dependencies);

    const firstTick = runScheduledTick();
    await runScheduledTick();
    finishFirstRun(SUMMARY);
    await firstTick;

    expect(runPlatformBillingJob).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('should run again once the previous tick has finished', async () => {
    startPlatformBillingCron(prisma, logger, dependencies);

    await runScheduledTick();
    await runScheduledTick();

    expect(runPlatformBillingJob).toHaveBeenCalledTimes(2);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
