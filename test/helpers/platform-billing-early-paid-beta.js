import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import {
  DAY_MS,
  FIRST_CHARGE_DATE_AFTER_BETA,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  HOUR_MS,
  VALID_CPF,
  seedStudent,
} from './platform-billing-fixtures.js';

const { BETA, PRO } = PLATFORM_PLAN_TIERS;
const STUDENT_NUMBER_WIDTH = 2;

// The day the trainer pays: months before the beta ends and before the first charge is due.
export const PAID_EARLY_AT = new Date('2026-12-05T15:00:00.000Z');
export const PAID_EARLY_DAY = '2026-12-05';
export const DAY_AFTER_PAYING = '2026-12-06';
export const DAY_BEFORE_PAYING = '2026-12-04';

export const FIRST_DUE_DATE = FIRST_CHARGE_DATE_AFTER_BETA;
export const PAID_PERIOD_START = new Date(`${FIRST_DUE_DATE}T00:00:00.000Z`);
export const PAID_PERIOD_END_MONTHLY = new Date('2027-04-17T00:00:00.000Z');
export const PAID_PERIOD_END_YEARLY = new Date('2028-03-17T00:00:00.000Z');

export const EARLY_ASAAS_CUSTOMER_ID = 'cus_early_beta_1';
export const EARLY_ASAAS_SUBSCRIPTION_ID = 'sub_early_beta_1';
export const EARLY_PAYMENT_ID = 'pay_early_beta_1';
export const EARLY_INVOICE_URL = 'https://sandbox.asaas.com/i/early_beta_1';
export const FOUNDER_PRO_MONTHLY = FOUNDER_PRICES.PRO.monthly;

// A founder with more active students than the bought plan allows (PRO keeps 50).
export const FOUNDER_STUDENT_COUNT = 65;
export const PRO_STUDENT_CAP = PLAN_LIMITS.PRO.studentCap;

// Row of a BETA founder right after checking out PRO monthly: the first charge is scheduled for after the beta and still unpaid.
export function betaRowWithOpenCheckout(overrides = {}) {
  return {
    tier: BETA,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    asaasCustomerId: EARLY_ASAAS_CUSTOMER_ID,
    asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID,
    checkoutPendingSince: new Date(PAID_EARLY_AT.getTime() - HOUR_MS),
    billingCycle: ASAAS_CYCLES.MONTHLY,
    priceAmount: FOUNDER_PRO_MONTHLY,
    founderPricing: true,
    founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
    cpfCnpj: VALID_CPF,
    ...overrides,
  };
}

// Row of that founder once the first charge was confirmed before its due date: still BETA, with the bought tier waiting for the paid period.
export function betaRowPaidEarly(overrides = {}) {
  return betaRowWithOpenCheckout({
    checkoutPendingSince: null,
    pendingTier: PRO,
    pendingUpgradePaymentId: null,
    currentPeriodStart: PAID_PERIOD_START,
    currentPeriodEnd: PAID_PERIOD_END_MONTHLY,
    ...overrides,
  });
}

// Asaas payment object of the first charge of the checkout, as the PAYMENT_CONFIRMED and PAYMENT_RECEIVED events carry it.
export function firstChargeOf(trainerId, overrides = {}) {
  return {
    id: EARLY_PAYMENT_ID,
    subscription: EARLY_ASAAS_SUBSCRIPTION_ID,
    customer: EARLY_ASAAS_CUSTOMER_ID,
    value: FOUNDER_PRO_MONTHLY,
    dueDate: FIRST_DUE_DATE,
    status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
    billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    invoiceUrl: EARLY_INVOICE_URL,
    externalReference: `tier:${PRO}:trainer:${trainerId}`,
    ...overrides,
  };
}

// Id of the student in the given position of the recency order (1 trained most recently).
function studentIdAt(position) {
  return `student-${String(position).padStart(STUDENT_NUMBER_WIDTH, '0')}`;
}

// Seeds `count` active students of the trainer, each one having trained a day before the previous one.
export function seedStudentsByRecency(world, trainerId, count, now = PAID_EARLY_AT) {
  for (let position = 1; position <= count; position += 1) {
    seedStudent(world, trainerId, studentIdAt(position), { lastWorkoutAt: new Date(now.getTime() - position * DAY_MS) });
  }
}

// Sorted ids of the `count` students who trained most recently among the ones `seedStudentsByRecency` created.
export function mostRecentlyActiveIds(count) {
  return Array.from({ length: count }, (_, index) => studentIdAt(index + 1)).sort();
}
