import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { marker: 'prisma' } }));
vi.mock('../../src/jobs/platform-billing-cron.js', () => ({ startPlatformBillingCron: vi.fn() }));
vi.mock('../../src/jobs/briefing-cron.js', () => ({ startBriefingCron: vi.fn() }));
vi.mock('../../src/jobs/subscription-cycle-cron.js', () => ({ startSubscriptionCycleCron: vi.fn() }));
vi.mock('../../src/jobs/consistency-close-cron.js', () => ({ startConsistencyCloseCron: vi.fn() }));
vi.mock('../../src/jobs/student-feedback-cron.js', () => ({ startStudentFeedbackCron: vi.fn() }));

import { setupApp } from '../helpers/setup-app.js';
import { startPlatformBillingCron } from '../../src/jobs/platform-billing-cron.js';
import { restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { ADMINS_BILLING_MODE } from '../helpers/platform-billing-admins.js';

const FORCE_VARIABLE = 'ENABLE_PLATFORM_BILLING_CRON';
const BOOT_TIMEOUT_MS = 30000;
const REGISTRATION_CASES = [
  { nodeEnv: 'production', force: undefined, scheduled: true },
  { nodeEnv: 'production', force: 'false', scheduled: true },
  { nodeEnv: 'test', force: undefined, scheduled: false },
  { nodeEnv: 'staging', force: undefined, scheduled: false },
  { nodeEnv: 'staging', force: 'true', scheduled: true },
];

describe('registration of the platform-billing-cron with PLATFORM_BILLING_ENABLED=admins', () => {
  let app;

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    vi.unstubAllEnvs();
    restoreBillingConfig();
  });

  it.each(REGISTRATION_CASES)(
    'should have scheduled = $scheduled with NODE_ENV=$nodeEnv and ENABLE_PLATFORM_BILLING_CRON=$force',
    async ({ nodeEnv, force, scheduled }) => {
      vi.stubEnv('NODE_ENV', nodeEnv);
      vi.stubEnv(FORCE_VARIABLE, force);
      setBillingConfig({ enabled: ADMINS_BILLING_MODE });

      app = await setupApp();

      expect(startPlatformBillingCron).toHaveBeenCalledTimes(scheduled ? 1 : 0);
    },
    BOOT_TIMEOUT_MS,
  );
});
