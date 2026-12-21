import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { marker: 'prisma' } }));
vi.mock('../../src/jobs/platform-billing-cron.js', () => ({ startPlatformBillingCron: vi.fn() }));
vi.mock('../../src/jobs/briefing-cron.js', () => ({ startBriefingCron: vi.fn() }));
vi.mock('../../src/jobs/subscription-cycle-cron.js', () => ({ startSubscriptionCycleCron: vi.fn() }));
vi.mock('../../src/jobs/consistency-close-cron.js', () => ({ startConsistencyCloseCron: vi.fn() }));
vi.mock('../../src/jobs/student-feedback-cron.js', () => ({ startStudentFeedbackCron: vi.fn() }));

import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import emailHandler from '../../src/config/email-handler.js';
import { setupApp } from '../helpers/setup-app.js';
import { startPlatformBillingCron } from '../../src/jobs/platform-billing-cron.js';
import { restoreBillingConfig, setBillingConfig } from '../helpers/platform-billing-fixtures.js';

const PRODUCTION = 'production';
const TEST = 'test';
const STAGING = 'staging';
const FORCE_VARIABLE = 'ENABLE_PLATFORM_BILLING_CRON';
const BOOT_TIMEOUT_MS = 30000;
const REGISTRATION_CASES = [
  { nodeEnv: PRODUCTION, billingEnabled: true, force: undefined, scheduled: true },
  { nodeEnv: PRODUCTION, billingEnabled: false, force: undefined, scheduled: false },
  { nodeEnv: PRODUCTION, billingEnabled: false, force: 'true', scheduled: true },
  { nodeEnv: PRODUCTION, billingEnabled: true, force: 'false', scheduled: true },
  { nodeEnv: TEST, billingEnabled: true, force: undefined, scheduled: false },
  { nodeEnv: TEST, billingEnabled: false, force: undefined, scheduled: false },
  { nodeEnv: TEST, billingEnabled: false, force: 'true', scheduled: true },
  { nodeEnv: TEST, billingEnabled: true, force: 'false', scheduled: false },
  { nodeEnv: STAGING, billingEnabled: true, force: undefined, scheduled: false },
  { nodeEnv: STAGING, billingEnabled: true, force: 'true', scheduled: true },
];

describe('registration of the platform-billing-cron at server boot', () => {
  let app;

  const boot = async ({ nodeEnv, billingEnabled, force }) => {
    vi.stubEnv('NODE_ENV', nodeEnv);
    vi.stubEnv(FORCE_VARIABLE, force);
    setBillingConfig({ enabled: billingEnabled });
    app = await setupApp();
  };

  afterEach(async () => {
    if (app) await app.close();
    app = null;
    vi.unstubAllEnvs();
    restoreBillingConfig();
  });

  it.each(REGISTRATION_CASES)(
    'should have scheduled = $scheduled with NODE_ENV=$nodeEnv, billing enabled = $billingEnabled and ENABLE_PLATFORM_BILLING_CRON=$force',
    async (registrationCase) => {
      await boot(registrationCase);

      expect(startPlatformBillingCron).toHaveBeenCalledTimes(registrationCase.scheduled ? 1 : 0);
    },
    BOOT_TIMEOUT_MS,
  );

  it(
    'should give the job prisma, the server logger, the Asaas config, the HTTP client and the email handler',
    async () => {
      await boot({ nodeEnv: TEST, billingEnabled: true, force: 'true' });

      expect(startPlatformBillingCron).toHaveBeenCalledWith(prisma, app.log, {
        asaasConfig: config.asaas,
        httpClient: fetch,
        emailHandler,
      });
    },
    BOOT_TIMEOUT_MS,
  );
});
