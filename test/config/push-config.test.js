import { describe, it, expect, vi, afterEach } from 'vitest';
import { ConsistencyRemindersScope } from '../../src/constants/consistency-ranking.js';

// Loads a fresh config snapshot of the given environment with the given variables (undefined leaves one unset)
async function loadConfig(env, variables) {
  vi.resetModules();
  vi.stubEnv('NODE_ENV', env);
  for (const [name, value] of Object.entries(variables)) vi.stubEnv(name, value);
  return (await import('../../config/index.js')).default;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('config.consistencyReminders.scope parsed from CONSISTENCY_REMINDERS_SCOPE', () => {
  it('GAM-57 defaults to all in every environment and accepts admins (AD-078)', async () => {
    for (const env of ['development', 'staging', 'production']) {
      expect((await loadConfig(env, { CONSISTENCY_REMINDERS_SCOPE: '' })).consistencyReminders.scope).toBe(ConsistencyRemindersScope.ALL);
    }
    expect((await loadConfig('production', { CONSISTENCY_REMINDERS_SCOPE: ' ADMINS ' })).consistencyReminders.scope).toBe(ConsistencyRemindersScope.ADMINS);
    expect((await loadConfig('production', { CONSISTENCY_REMINDERS_SCOPE: 'everyone' })).consistencyReminders.scope).toBe(ConsistencyRemindersScope.ALL);
  });
});

describe('config.push parsed from ENABLE_PUSH and the FCM variables', () => {
  it('GAM-42 keeps push off unless ENABLE_PUSH is on, and never on in tests', async () => {
    expect((await loadConfig('production', { ENABLE_PUSH: '' })).push.enabled).toBe(false);
    expect((await loadConfig('production', { ENABLE_PUSH: 'true' })).push.enabled).toBe(true);
    expect((await loadConfig('test', { ENABLE_PUSH: 'true' })).push.enabled).toBe(false);
  });

  it('reads the FCM service account, null when blank', async () => {
    const config = await loadConfig('production', { FIREBASE_PROJECT_ID: 'teufit', FCM_CLIENT_EMAIL: ' push@teufit.iam ', FCM_PRIVATE_KEY: '' });

    expect(config.push).toEqual(expect.objectContaining({ projectId: 'teufit', clientEmail: 'push@teufit.iam', privateKey: null }));
  });
});
