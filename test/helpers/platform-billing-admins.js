import { Roles } from '../../src/constants/roles.js';
import { enableBilling, seedTrainer } from './platform-billing-fixtures.js';

// Value of PLATFORM_BILLING_ENABLED (and of config.platformBilling.enabled once parsed) that bills only the admin trainers.
export const ADMINS_BILLING_MODE = 'admins';

export const ADMIN_TRAINER_ROLES = Object.freeze([Roles.ADMIN, Roles.TRAINER]);
export const PLAIN_TRAINER_ROLES = Object.freeze([Roles.TRAINER]);

// Switches platform billing to the admins-only mode, with the planned defaults plus the given overrides.
export function enableBillingForAdmins(overrides = {}) {
  enableBilling({ ...overrides, enabled: ADMINS_BILLING_MODE });
}

// Seeds a trainer whose user holds the admin role in the database (billing applies in the admins mode).
export function seedAdminTrainer(world, { key = 'admin', subscription = {} } = {}) {
  return seedTrainer(world, { key, subscription, user: { roles: [...ADMIN_TRAINER_ROLES] } });
}

// Seeds a trainer whose user does not hold the admin role (billing stays off in the admins mode).
export function seedPlainTrainer(world, { key = 'plain', subscription = {} } = {}) {
  return seedTrainer(world, { key, subscription, user: { roles: [...PLAIN_TRAINER_ROLES] } });
}
