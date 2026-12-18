import { COLLABORATOR_CAP } from './collaborator.js';

export const PLATFORM_PLAN_TIERS = Object.freeze({
  FREE: 'FREE',
  STARTER: 'STARTER',
  PRO: 'PRO',
  PLATINUM: 'PLATINUM',
  DIAMOND: 'DIAMOND',
  BETA: 'BETA',
});

export const PLATFORM_PLAN_TIER_ORDER = Object.freeze([
  PLATFORM_PLAN_TIERS.FREE,
  PLATFORM_PLAN_TIERS.STARTER,
  PLATFORM_PLAN_TIERS.PRO,
  PLATFORM_PLAN_TIERS.PLATINUM,
  PLATFORM_PLAN_TIERS.DIAMOND,
  PLATFORM_PLAN_TIERS.BETA,
]);

// Tiers a trainer can buy through Asaas checkout (BETA is granted by invite or admin only; PLATINUM is no longer sold).
export const PURCHASABLE_TIERS = Object.freeze([
  PLATFORM_PLAN_TIERS.STARTER,
  PLATFORM_PLAN_TIERS.PRO,
  PLATFORM_PLAN_TIERS.DIAMOND,
]);

// Paid tiers a row may hold or a paid-plan request may name: the purchasable ones plus the retired PLATINUM (old rows, old clients).
export const PAID_TIERS = Object.freeze([
  PLATFORM_PLAN_TIERS.STARTER,
  PLATFORM_PLAN_TIERS.PRO,
  PLATFORM_PLAN_TIERS.PLATINUM,
  PLATFORM_PLAN_TIERS.DIAMOND,
]);

// Whether the tier can be bought through Asaas checkout.
export function isPurchasableTier(tier) {
  return PURCHASABLE_TIERS.includes(tier);
}

// Whether a stored tier is a paid one (a leftover PLATINUM row is billed as PRO).
export function isPaidTier(tier) {
  return PAID_TIERS.includes(tier);
}

// Tier a stored or requested tier stands for: the retired PLATINUM was merged into PRO.
export function normalizeTier(tier) {
  return tier === PLATFORM_PLAN_TIERS.PLATINUM ? PLATFORM_PLAN_TIERS.PRO : tier;
}

// Whether two tiers stand for the same plan (PLATINUM and PRO do).
export function isSameTier(tier, otherTier) {
  return normalizeTier(tier) === normalizeTier(otherTier);
}

// Row data that detaches a subscription from Asaas while keeping its tier (invite-granted tiers are never billed).
export const ASAAS_UNLINK_DATA = Object.freeze({
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
  pastDueSince: null,
  status: 'ACTIVE',
});

// Row data that forgets the paid upgrades of the period, so a refund of their charges can no longer put the plan back on the previous tier.
export const NO_UPGRADE_TO_UNDO = Object.freeze({
  upgradedFromTier: null,
  upgradedFromPrice: null,
  upgradePaymentIds: [],
});

// Whether `nextTier` ranks above `currentTier` in the plan ladder.
export function isTierUpgrade(currentTier, nextTier) {
  return PLATFORM_PLAN_TIER_ORDER.indexOf(normalizeTier(nextTier)) > PLATFORM_PLAN_TIER_ORDER.indexOf(normalizeTier(currentTier));
}

const DIAMOND_LIMITS = Object.freeze({
  studentCap: Infinity,
  aiActionsPerStudent: Infinity,
  aiActionsTrainerCap: 1000,
  branding: true,
  championships: true,
  collaboratorCap: COLLABORATOR_CAP,
});

const PRO_LIMITS = Object.freeze({
  studentCap: 50,
  aiActionsPerStudent: 5,
  aiActionsTrainerCap: null,
  branding: true,
  championships: true,
  collaboratorCap: 0,
});

export const PLAN_LIMITS = Object.freeze({
  FREE: {
    studentCap: 3,
    aiActionsPerStudent: 0,
    aiActionsTrainerCap: 0,
    branding: false,
    championships: false,
    collaboratorCap: 0,
  },
  STARTER: {
    studentCap: 10,
    aiActionsPerStudent: 3,
    aiActionsTrainerCap: 20,
    branding: false,
    championships: false,
    collaboratorCap: 0,
  },
  PRO: PRO_LIMITS,
  PLATINUM: PRO_LIMITS,
  DIAMOND: DIAMOND_LIMITS,
  BETA: { ...DIAMOND_LIMITS },
});

export const PLATFORM_PLAN_ERRORS = Object.freeze({
  STUDENT_CAP_EXCEEDED: {
    code: 'STUDENT_CAP_EXCEEDED',
    messageCode: 'platformPlan.studentCapExceeded',
    status: 403,
  },
  AI_NOT_AVAILABLE: {
    code: 'AI_NOT_AVAILABLE',
    messageCode: 'platformPlan.aiNotAvailable',
    status: 403,
  },
  AI_ACTIONS_EXCEEDED: {
    code: 'AI_ACTIONS_EXCEEDED',
    messageCode: 'platformPlan.aiActionsExceeded',
    status: 403,
  },
  AI_TRIAL_DAILY_LIMIT: {
    code: 'AI_TRIAL_DAILY_LIMIT',
    messageCode: 'platformPlan.aiTrialDailyLimit',
    status: 403,
  },
  BRANDING_NOT_AVAILABLE: {
    code: 'BRANDING_NOT_AVAILABLE',
    messageCode: 'platformPlan.brandingNotAvailable',
    status: 403,
  },
  CHAMPIONSHIPS_NOT_AVAILABLE: {
    code: 'CHAMPIONSHIPS_NOT_AVAILABLE',
    messageCode: 'platformPlan.championshipsNotAvailable',
    status: 403,
  },
  STUDENT_BLOCKED_ON_PLAN: {
    code: 'STUDENT_BLOCKED_ON_PLAN',
    messageCode: 'platformPlan.studentBlockedOnPlan',
    status: 403,
  },
  NO_PAID_SUBSCRIPTION: {
    code: 'PLATFORM_PLAN_NO_PAID_SUBSCRIPTION',
    messageCode: 'resource.conflict',
    status: 409,
  },
  BETA_WITH_PAID_SUBSCRIPTION: {
    code: 'PLATFORM_PLAN_BETA_WITH_PAID_SUBSCRIPTION',
    messageCode: 'resource.conflict',
    status: 409,
  },
  CHECKOUT_CONFLICT: {
    code: 'PLATFORM_PLAN_CHECKOUT_CONFLICT',
    messageCode: 'resource.conflict',
    status: 409,
  },
  CHANGE_NOT_ALLOWED: {
    code: 'PLATFORM_PLAN_CHANGE_NOT_ALLOWED',
    messageCode: 'resource.conflict',
    status: 409,
  },
  CHECKOUT_ALREADY_ACTIVE: {
    code: 'PLATFORM_PLAN_CHECKOUT_ALREADY_ACTIVE',
    messageCode: 'platformPlan.checkoutAlreadyActive',
    status: 409,
  },
  INVALID_TAX_ID: {
    code: 'PLATFORM_PLAN_INVALID_TAX_ID',
    messageCode: 'platformPlan.invalidTaxId',
    status: 400,
  },
  ACTIVE_STUDENTS_OVER_CAP: {
    code: 'PLATFORM_PLAN_ACTIVE_STUDENTS_OVER_CAP',
    messageCode: 'platformPlan.activeStudentsOverCap',
    status: 400,
  },
  REFUND_FAILED: {
    code: 'PLATFORM_PLAN_REFUND_FAILED',
    messageCode: 'platformPlan.refundFailed',
    status: 502,
  },
});

const PRO_PRICES = Object.freeze({ monthly: 79.90, yearly: 799.00 });

export const PLAN_PRICES = Object.freeze({
  STARTER: { monthly: 19.90, yearly: 199.00 },
  PRO: PRO_PRICES,
  PLATINUM: PRO_PRICES,
  DIAMOND: { monthly: 149.90, yearly: 1499.00 },
});

// Paid tiers that get the founder discount; STARTER is always sold at list price.
export const FOUNDER_DISCOUNT_TIERS = Object.freeze([
  PLATFORM_PLAN_TIERS.PRO,
  PLATFORM_PLAN_TIERS.PLATINUM,
  PLATFORM_PLAN_TIERS.DIAMOND,
]);

// Cents every monthly founder price ends in (47,90 / 89,90).
export const FOUNDER_MONTHLY_CENTS = 0.9;

// Tier of a free trial (trials started before signup moved to FREE; no new trial is started).
export const TRIAL_TIER = PLATFORM_PLAN_TIERS.DIAMOND;

// iArnold actions per student during the whole free trial (abuse protection; the other trial limits stay DIAMOND's).
export const TRIAL_AI_ACTIONS_PER_STUDENT = 3;

// iArnold actions of the trainer during the whole free trial.
export const TRIAL_AI_ACTIONS_TRAINER_CAP = 20;

// iArnold messages (recorded message events) a trainer may send per day, in America/Sao_Paulo, while on the free trial.
export const TRIAL_AI_MESSAGES_PER_DAY = 30;

// Days after the first payment in which cancelling refunds it (the money-back guarantee).
export const GUARANTEE_DAYS = 7;

// iArnold actions used since the first payment above which the guarantee no longer refunds.
export const GUARANTEE_MAX_AI_ACTIONS = 20;

// iArnold messages sent since the first payment above which the guarantee no longer refunds.
export const GUARANTEE_MAX_AI_MESSAGES = 50;

// Why the 7-day guarantee does not refund a paid plan, in the order GET /trainer/platform-plan reports the first that applies.
export const GUARANTEE_REASONS = Object.freeze({
  OTHER_PAYMENT: 'OTHER_PAYMENT',
  WINDOW_ENDED: 'WINDOW_ENDED',
  AI_ACTIONS_EXCEEDED: 'AI_ACTIONS_EXCEEDED',
  AI_MESSAGES_EXCEEDED: 'AI_MESSAGES_EXCEEDED',
});

// Kind of a tier change answered by the preview of POST /trainer/platform-plan/change.
export const TIER_CHANGE_KINDS = Object.freeze({
  UPGRADE: 'UPGRADE',
  DOWNGRADE: 'DOWNGRADE',
});

// São Paulo days before its due day from which a Pix charge is announced by email.
export const PIX_CHARGE_AVAILABLE_DAYS_BEFORE_DUE = 10;

// São Paulo days before its due day from which the due-soon email of a Pix charge goes out (the day before and the due day).
export const PIX_DUE_SOON_DAYS_BEFORE_DUE = 1;

// Hours an unpaid checkout may stay open before the billing job deletes it at Asaas.
export const ABANDONED_CHECKOUT_HOURS = 24;

// Days after its due date a boleto checkout may still clear before the billing job deletes it at Asaas.
export const BOLETO_ABANDONED_DAYS_AFTER_DUE = 5;

// Days before the end of the trial on which the trainer is warned by email.
export const TRIAL_NOTICE_DAYS = Object.freeze([7, 3, 1]);

// Days before the end of the beta on which BETA trainers are warned by email.
export const BETA_NOTICE_DAYS = Object.freeze([45, 30, 14, 7, 3, 1]);

// Smallest charge Asaas accepts, in BRL; a prorated upgrade below it is applied without a charge.
export const ASAAS_MINIMUM_CHARGE = 5;

// Value of PLATFORM_BILLING_ENABLED (and of config.platformBilling.enabled) that turns platform billing on only for the trainers whose user holds the admin role.
export const PLATFORM_BILLING_MODES = Object.freeze({
  ADMINS: 'admins',
});

export const PLATFORM_BILLING_EVENTS = Object.freeze({
  TRIAL_ENDING: 'TRIAL_ENDING',
  BETA_ENDING: 'BETA_ENDING',
  PAYMENT_FAILED: 'PAYMENT_FAILED',
  PLAN_DOWNGRADED: 'PLAN_DOWNGRADED',
  PIX_CHARGE_AVAILABLE: 'PIX_CHARGE_AVAILABLE',
  PIX_CHARGE_DUE_SOON: 'PIX_CHARGE_DUE_SOON',
});

// Values of the `event` field of structured log entries that someone has to act on by hand.
export const PLATFORM_BILLING_LOG_EVENTS = Object.freeze({
  ORPHAN_PAYMENT: 'platform_billing.orphan_payment',
  REPRICE_FAILED: 'platform_billing.reprice_failed',
  REFUND_NOT_REVOKED: 'platform_billing.refund_not_revoked',
  SUBSCRIPTION_NOT_DELETED: 'platform_billing.subscription_not_deleted',
  REFUND_UNVERIFIED: 'platform_billing.refund_unverified',
});

// Why the billing job or a webhook moved a subscription to FREE.
export const PLATFORM_DOWNGRADE_REASONS = Object.freeze({
  TRIAL_ENDED: 'TRIAL_ENDED',
  BETA_ENDED: 'BETA_ENDED',
  PERIOD_ENDED: 'PERIOD_ENDED',
  PAST_DUE: 'PAST_DUE',
  PAYMENT_REVOKED: 'PAYMENT_REVOKED',
});

export const ASAAS_BILLING_TYPES = Object.freeze({
  PIX: 'PIX',
  CREDIT_CARD: 'CREDIT_CARD',
  BOLETO: 'BOLETO',
  UNDEFINED: 'UNDEFINED',
});

export const ASAAS_CYCLES = Object.freeze({
  MONTHLY: 'MONTHLY',
  YEARLY: 'YEARLY',
});

export const ASAAS_PAYMENT_STATUSES = Object.freeze({
  PENDING: 'PENDING',
  CONFIRMED: 'CONFIRMED',
  OVERDUE: 'OVERDUE',
  REFUNDED: 'REFUNDED',
});

// Asaas payment statuses (GET /payments/{id}) under which the money already left or is leaving the platform.
export const ASAAS_MONEY_GONE_STATUSES = Object.freeze([
  'REFUNDED',
  'REFUND_REQUESTED',
  'REFUND_IN_PROGRESS',
  'CHARGEBACK_REQUESTED',
  'CHARGEBACK_DISPUTE',
]);

export const PLATFORM_SUBSCRIPTION_STATUSES = Object.freeze({
  ACTIVE: 'ACTIVE',
  TRIALING: 'TRIALING',
  PAST_DUE: 'PAST_DUE',
  CANCELED: 'CANCELED',
});

export const PAST_DUE_GRACE_DAYS = 7;

export const ASAAS_WEBHOOK_ERRORS = Object.freeze({
  INVALID_SECRET: {
    code: 'UNAUTHORIZED',
    messageCode: 'webhook.invalidSecret',
    status: 401,
  },
});

export const ASAAS_WEBHOOK_EVENTS = Object.freeze({
  PAYMENT_CREATED: 'PAYMENT_CREATED',
  PAYMENT_CONFIRMED: 'PAYMENT_CONFIRMED',
  PAYMENT_RECEIVED: 'PAYMENT_RECEIVED',
  PAYMENT_OVERDUE: 'PAYMENT_OVERDUE',
  PAYMENT_REFUNDED: 'PAYMENT_REFUNDED',
  PAYMENT_CHARGEBACK_REQUESTED: 'PAYMENT_CHARGEBACK_REQUESTED',
  PAYMENT_DELETED: 'PAYMENT_DELETED',
  SUBSCRIPTION_INACTIVATED: 'SUBSCRIPTION_INACTIVATED',
  SUBSCRIPTION_CREATED: 'SUBSCRIPTION_CREATED',
  SUBSCRIPTION_DELETED: 'SUBSCRIPTION_DELETED',
  SUBSCRIPTION_UPDATED: 'SUBSCRIPTION_UPDATED',
});

export function getBillingMonth(date = new Date()) {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}
