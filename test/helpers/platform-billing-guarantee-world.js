import { vi } from 'vitest';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLAN_LIMITS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { DAY_MS, LIST_PRICES, VALID_CPF, createAsaasClientMock } from './platform-billing-fixtures.js';
import { wrapBillingPrisma } from './platform-billing-review-world.js';

const { PRO } = PLATFORM_PLAN_TIERS;
const { CONFIRMED, REFUNDED } = ASAAS_PAYMENT_STATUSES;

// The product rule under test: money back for seven days after the first payment, for at most twenty iArnold actions.
export const GUARANTEE_DAYS = 7;
export const GUARANTEE_MAX_AI_ACTIONS = 20;

// The trainer pays the first charge of PRO monthly on its due date.
export const PAID_AT = new Date('2026-12-05T15:00:00.000Z');
export const PAID_DAY = '2026-12-05';
export const PERIOD_START = new Date(`${PAID_DAY}T00:00:00.000Z`);
export const PERIOD_END = new Date('2027-01-05T00:00:00.000Z');
export const GUARANTEE_ENDS_AT = new Date(PAID_AT.getTime() + GUARANTEE_DAYS * DAY_MS);
export const INSIDE_GUARANTEE = new Date(PAID_AT.getTime() + 2 * DAY_MS);
export const LAST_INSTANT_OF_GUARANTEE = new Date(GUARANTEE_ENDS_AT.getTime() - 1);
export const EIGHT_DAYS_AFTER_PAYING = new Date(PAID_AT.getTime() + (GUARANTEE_DAYS + 1) * DAY_MS);
export const BEFORE_PAYING = new Date(PAID_AT.getTime() - DAY_MS);

export const ASAAS_CUSTOMER_ID = 'cus_guarantee_1';
export const ASAAS_SUBSCRIPTION_ID = 'sub_guarantee_1';
export const FIRST_PAYMENT_ID = 'pay_guarantee_first';
export const SECOND_PAYMENT_ID = 'pay_guarantee_second';
export const NEXT_CHARGE_ID = 'pay_guarantee_next_charge';

export const FREE_STUDENT_CAP = PLAN_LIMITS.FREE.studentCap;

// Error a refund that Asaas refused must surface (the contract of PLATFORM_PLAN_ERRORS.REFUND_FAILED).
export const REFUND_FAILED = Object.freeze({
  httpStatus: 502,
  error: 'PLATFORM_PLAN_REFUND_FAILED',
  messageCode: 'platformPlan.refundFailed',
});
export const REFUND_FAILED_DEFINITION = Object.freeze({
  code: REFUND_FAILED.error,
  messageCode: REFUND_FAILED.messageCode,
  status: REFUND_FAILED.httpStatus,
});
export const REFUND_FAILED_PT_BR = 'Não foi possível solicitar o reembolso agora. Tente novamente em instantes.';
export const REFUND_FAILED_EN_US = 'We could not request the refund right now. Please try again shortly.';

export const NOT_ELIGIBLE_WITHOUT_END = Object.freeze({ eligible: false, endsAt: null });

// Row of a paid PRO monthly plan at list price whose first charge was just confirmed.
export function paidPlanRow(overrides = {}) {
  return {
    tier: PRO,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    asaasCustomerId: ASAAS_CUSTOMER_ID,
    asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
    billingCycle: ASAAS_CYCLES.MONTHLY,
    priceAmount: LIST_PRICES.PRO.monthly,
    cpfCnpj: VALID_CPF,
    currentPeriodStart: PERIOD_START,
    currentPeriodEnd: PERIOD_END,
    pendingTier: null,
    pendingUpgradePaymentId: null,
    ...overrides,
  };
}

// Columns of the stored row of the first charge, CONFIRMED when it was paid.
export function firstPaymentData(subscriptionId, overrides = {}) {
  return {
    subscriptionId,
    asaasPaymentId: FIRST_PAYMENT_ID,
    amount: LIST_PRICES.PRO.monthly,
    status: CONFIRMED,
    dueDate: PERIOD_START,
    paidAt: PAID_AT,
    billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    ...overrides,
  };
}

// Inserts a payment row of the subscription into the world; by default the confirmed first charge.
export function seedPayment(world, subscriptionId, overrides = {}) {
  return world.insert('platformSubscriptionPayment', firstPaymentData(subscriptionId, overrides));
}

// Inserts `count` iArnold usage events of the trainer, all created at the given instant.
export function seedAiActions(world, trainerId, count, createdAt) {
  for (let index = 0; index < count; index += 1) {
    world.insert('aiUsageEvent', { trainerId, studentId: null, action: 'chat', billingMonth: '2026-12', createdAt });
  }
}

// Asaas payment object of a stored charge, as the PAYMENT_REFUNDED event carries it.
export function refundedChargeOf(trainerId, overrides = {}) {
  return {
    id: FIRST_PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    customer: ASAAS_CUSTOMER_ID,
    value: LIST_PRICES.PRO.monthly,
    dueDate: PAID_DAY,
    status: REFUNDED,
    billingType: ASAAS_BILLING_TYPES.CREDIT_CARD,
    externalReference: `tier:${PRO}:trainer:${trainerId}`,
    ...overrides,
  };
}

// Builds the module mock of src/billing/asaas-client.js with the refund call the guarantee adds.
export function createGuaranteeAsaasClientMock() {
  return { ...createAsaasClientMock(), refundPayment: vi.fn() };
}

/**
 * Wraps the prisma of a billing world so another request refunds the payment right before this one tries to claim it.
 * @param {{ prisma: object }} world - the world of `createBillingWorld()`
 * @param {string} asaasPaymentId - the charge both requests want to refund
 * @returns {object} a prisma stand-in for the request that loses the claim
 */
export function prismaLosingTheRefundClaim(world, asaasPaymentId) {
  let claimedByTheOther = false;
  const loseTheClaim = async (original, args) => {
    if (!claimedByTheOther) {
      claimedByTheOther = true;
      await world.prisma.platformSubscriptionPayment.updateMany({ where: { asaasPaymentId, status: CONFIRMED }, data: { status: REFUNDED } });
    }
    return original(args);
  };
  return wrapBillingPrisma(world.prisma, { overrides: { platformSubscriptionPayment: { updateMany: loseTheClaim } } });
}

// Builds one spy per Prisma method a billing path could call on a model, all answering the given read result.
function spyModel(readResult) {
  return {
    findFirst: vi.fn().mockResolvedValue(readResult),
    findUnique: vi.fn().mockResolvedValue(readResult),
    findMany: vi.fn().mockResolvedValue(readResult ? [readResult] : []),
    count: vi.fn().mockResolvedValue(readResult ? 1 : 0),
    groupBy: vi.fn().mockResolvedValue([]),
    aggregate: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue(readResult),
    updateMany: vi.fn().mockResolvedValue({ count: readResult ? 1 : 0 }),
    upsert: vi.fn().mockResolvedValue(readResult),
    deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  };
}

/**
 * Builds a spy-only prisma for the cancel path with platform billing off, where the exact call shape is the contract.
 * @param {{ subscription?: object | null, payment?: object | null }} [rows] - what the reads of each model answer
 * @returns {object} a prisma stand-in whose every method is a `vi.fn()`
 */
export function createCancelSpyPrisma({ subscription = null, payment = null } = {}) {
  return {
    platformSubscription: spyModel(subscription),
    platformSubscriptionPayment: spyModel(payment),
    aiUsageEvent: spyModel(null),
    trainerStudent: spyModel(null),
  };
}

// Lists the names of the spied methods of a model that were called at least once.
export function calledMethods(spiedModel) {
  return Object.entries(spiedModel)
    .filter(([, spy]) => spy.mock.calls.length > 0)
    .map(([method]) => method);
}
