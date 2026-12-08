import { vi } from 'vitest';
import config from '../../config/index.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;

export const TRIAL_DAYS = 14;
export const FOUNDER_DISCOUNT_PERCENT = 40;
export const FOUNDER_GRACE_DAYS = 30;
export const BETA_END_DATE = '2027-02-15T12:00:00.000Z';
export const BETA_END = new Date(BETA_END_DATE);
export const FOUNDER_EXPIRY_AFTER_BETA = new Date(BETA_END.getTime() + FOUNDER_GRACE_DAYS * DAY_MS);
export const FIRST_CHARGE_DATE_AFTER_BETA = '2027-03-17';

export const VALID_CPF = '52998224725';
export const VALID_CPF_FORMATTED = '529.982.247-25';
export const VALID_CNPJ = '11222333000181';
export const INVALID_CPF_CHECK_DIGITS = '52998224700';
export const INVALID_CPF_REPEATED = '11111111111';

export const LIST_PRICES = Object.freeze({
  STARTER: { monthly: 19.9, yearly: 199 },
  PRO: { monthly: 49.9, yearly: 499 },
  PLATINUM: { monthly: 99.9, yearly: 999 },
  DIAMOND: { monthly: 149.9, yearly: 1499 },
});

export const FOUNDER_PRICES = Object.freeze({
  PRO: { monthly: 29.9, yearly: 299 },
  PLATINUM: { monthly: 59.9, yearly: 599 },
  DIAMOND: { monthly: 89.9, yearly: 899 },
});

export const ASAAS_CONFIG = Object.freeze({ apiKey: 'test-api-key', env: 'sandbox' });

const BILLING_CONFIG_DEFAULTS = Object.freeze({
  enabled: false,
  betaEndDate: null,
  trialDays: TRIAL_DAYS,
  founderDiscountPercent: FOUNDER_DISCOUNT_PERCENT,
  founderGraceDays: FOUNDER_GRACE_DAYS,
});

const ASAAS_CLIENT_FUNCTIONS = Object.freeze([
  'createCustomer',
  'getCustomer',
  'updateCustomer',
  'createSubscription',
  'getSubscription',
  'updateSubscription',
  'deleteSubscription',
  'cancelSubscriptionAtNextCycle',
  'createPayment',
  'getPayment',
  'deletePayment',
  'listPaymentsBySubscription',
  'listSubscriptionPayments',
  'getPaymentPixQrCode',
]);

const originalBillingConfig = config.platformBilling ? { ...config.platformBilling } : null;

// Overwrites config.platformBilling in place (the object the services read at call time) for one test.
export function setBillingConfig(overrides = {}) {
  config.platformBilling ??= {};
  Object.assign(config.platformBilling, BILLING_CONFIG_DEFAULTS, overrides);
}

// Turns platform billing on with the planned defaults plus the given overrides.
export function enableBilling(overrides = {}) {
  setBillingConfig({ enabled: true, ...overrides });
}

// Puts config.platformBilling back to what the config module loaded (or to the planned defaults before it exists).
export function restoreBillingConfig() {
  setBillingConfig(originalBillingConfig ?? {});
}

// Builds a module mock of src/billing/asaas-client.js where every client function is a vi.fn().
export function createAsaasClientMock() {
  return Object.fromEntries(ASAAS_CLIENT_FUNCTIONS.map((name) => [name, vi.fn()]));
}

// Builds a silent logger with spies for every level the services use.
export function createLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
}

// Builds the injected email client of the billing job: one spy per billing email.
export function createBillingEmailHandler() {
  return {
    sendPlatformTrialEndingEmail: vi.fn().mockResolvedValue({ id: 'email-trial' }),
    sendPlatformBetaEndingEmail: vi.fn().mockResolvedValue({ id: 'email-beta' }),
    sendPlatformPaymentFailedEmail: vi.fn().mockResolvedValue({ id: 'email-payment-failed' }),
    sendPlatformPlanDowngradedEmail: vi.fn().mockResolvedValue({ id: 'email-downgraded' }),
  };
}

// Inserts a user, its Trainer row and (unless `subscription` is null) its PlatformSubscription into the world.
export function seedTrainer(world, { key = 'a', subscription = {}, user = {} } = {}) {
  const userId = `user-trainer-${key}`;
  const trainerId = `trainer-${key}`;
  const email = `trainer.${key}@example.com`;
  world.insert('user', { id: userId, email, firstName: `Trainer ${key}`, lastName: 'Teste', roles: ['trainer'], ...user });
  world.insert('trainer', { id: trainerId, userId });
  if (subscription !== null) world.insert('platformSubscription', { id: `platsub-${key}`, trainerId, ...subscription });
  return { userId, trainerId, email };
}

// Inserts one student user and its link to the trainer; `spec` overrides the TrainerStudent columns.
export function seedStudent(world, trainerId, studentId, spec = {}) {
  world.insert('user', { id: studentId, email: `${studentId}@example.com`, firstName: studentId, roles: ['student'] });
  world.insert('trainerStudent', { trainerId, studentId, ...spec });
  return studentId;
}

// Lists the student ids of a trainer that are active on the plan, sorted for stable comparison.
export function activeStudentIds(world, trainerId) {
  return world
    .rows('trainerStudent', { trainerId, activeOnPlan: true })
    .map((link) => link.studentId)
    .sort();
}
