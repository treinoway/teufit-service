import { vi } from 'vitest';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { FOUNDER_PRICES, LIST_PRICES, VALID_CPF, seedStudent } from './platform-billing-fixtures.js';
import { createSpyPrisma } from './platform-billing-review4-world.js';

const { PRO, PLATINUM } = PLATFORM_PLAN_TIERS;
const DAY_MS = 24 * 60 * 60 * 1000;
const STUDENT_NUMBER_WIDTH = 3;

// The trainer upgrades PRO -> PLATINUM on the tenth day of a monthly period.
export const UPGRADED_AT = new Date('2027-01-10T15:00:00.000Z');
export const UPGRADE_DAY = '2027-01-10';
export const PERIOD_START = new Date('2027-01-01T12:00:00.000Z');
export const PERIOD_START_DAY = '2027-01-01';
export const PERIOD_END = new Date('2027-02-01T12:00:00.000Z');
export const RENEWAL_DAY = '2027-02-01';
export const REFUNDED_AT = new Date(UPGRADED_AT.getTime() + 2 * DAY_MS);

export const ASAAS_CUSTOMER_ID = 'cus_upgrade_refund_1';
export const ASAAS_SUBSCRIPTION_ID = 'sub_upgrade_refund_1';
export const UPGRADE_PAYMENT_ID = 'pay_upgrade_refund_upgrade';
export const OLDER_UPGRADE_PAYMENT_ID = 'pay_upgrade_refund_older_upgrade';
export const SECOND_UPGRADE_PAYMENT_ID = 'pay_upgrade_refund_second_upgrade';
export const PERIOD_PAYMENT_ID = 'pay_upgrade_refund_period';
export const RENEWAL_PAYMENT_ID = 'pay_upgrade_refund_renewal';
export const UPGRADE_CHARGE_AMOUNT = 35.48;

// Row columns of a plan that carries no paid upgrade that could still be undone.
export const NO_UPGRADE_TO_UNDO = Object.freeze({ upgradedFromTier: null, upgradedFromPrice: null, upgradePaymentIds: [] });

// Price the checkout charges for a tier, cycle and founder state (STARTER has no founder price; FREE and BETA have none at all).
export function checkoutPriceOf(tier, billingCycle = ASAAS_CYCLES.MONTHLY, founderPricing = false) {
  const cycleKey = billingCycle === ASAAS_CYCLES.YEARLY ? 'yearly' : 'monthly';
  const founderPrice = founderPricing ? FOUNDER_PRICES[tier]?.[cycleKey] : undefined;
  return founderPrice ?? LIST_PRICES[tier]?.[cycleKey] ?? null;
}

// Reference Asaas stores on a subscription: the tier it bills and its trainer.
export function subscriptionReference(tier, trainerId) {
  return `tier:${tier}:trainer:${trainerId}`;
}

// Reference of the standalone charge that pays the prorated difference of an upgrade.
export function upgradeReference(tier, trainerId) {
  return `upgrade:${tier}:trainer:${trainerId}`;
}

// Row of a paid monthly plan at list price in the middle of its period, with no change pending and no upgrade to undo.
export function paidPlanRow(tier = PRO, overrides = {}) {
  return {
    tier,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    asaasCustomerId: ASAAS_CUSTOMER_ID,
    asaasSubscriptionId: ASAAS_SUBSCRIPTION_ID,
    billingCycle: ASAAS_CYCLES.MONTHLY,
    priceAmount: LIST_PRICES[tier].monthly,
    cpfCnpj: VALID_CPF,
    currentPeriodStart: PERIOD_START,
    currentPeriodEnd: PERIOD_END,
    pendingTier: null,
    pendingUpgradePaymentId: null,
    ...NO_UPGRADE_TO_UNDO,
    ...overrides,
  };
}

// Row of a paid plan whose upgrade is waiting for its prorated charge to be paid.
export function rowAwaitingUpgradeCharge({ from = PRO, to = PLATINUM, paymentId = UPGRADE_PAYMENT_ID, ...overrides } = {}) {
  return paidPlanRow(from, { pendingTier: to, pendingUpgradePaymentId: paymentId, ...overrides });
}

// Row of a plan after the webhook applied a paid upgrade: on the higher tier, remembering the tier and price it came from and the charges that paid for it.
export function rowAfterPaidUpgrade({ from = PRO, to = PLATINUM, paymentId = UPGRADE_PAYMENT_ID, paymentIds = [paymentId], ...overrides } = {}) {
  return paidPlanRow(to, {
    upgradedFromTier: from,
    upgradedFromPrice: checkoutPriceOf(from, overrides.billingCycle, overrides.founderPricing),
    upgradePaymentIds: paymentIds,
    ...overrides,
  });
}

// Asaas payment object of an upgrade charge: a standalone payment, so it names no Asaas subscription.
export function upgradeChargeOf(trainerId, { tier = PLATINUM, ...overrides } = {}) {
  return {
    id: UPGRADE_PAYMENT_ID,
    customer: ASAAS_CUSTOMER_ID,
    value: UPGRADE_CHARGE_AMOUNT,
    dueDate: UPGRADE_DAY,
    billingType: ASAAS_BILLING_TYPES.PIX,
    externalReference: upgradeReference(tier, trainerId),
    ...overrides,
  };
}

// Asaas payment object of a charge the subscription itself generated for a billing period.
export function periodChargeOf(trainerId, { tier = PLATINUM, ...overrides } = {}) {
  return {
    id: PERIOD_PAYMENT_ID,
    subscription: ASAAS_SUBSCRIPTION_ID,
    customer: ASAAS_CUSTOMER_ID,
    value: LIST_PRICES[tier].monthly,
    dueDate: PERIOD_START_DAY,
    billingType: ASAAS_BILLING_TYPES.PIX,
    externalReference: subscriptionReference(tier, trainerId),
    ...overrides,
  };
}

// Stores a charge of the trainer's subscription as CONFIRMED, the way its PAYMENT_CONFIRMED event left it.
export function seedConfirmedCharge(world, trainerId, { asaasPaymentId, amount, dueDate }) {
  return world.insert('platformSubscriptionPayment', {
    subscriptionId: world.row('platformSubscription', { trainerId }).id,
    asaasPaymentId,
    amount,
    status: ASAAS_PAYMENT_STATUSES.CONFIRMED,
    dueDate,
    paidAt: dueDate,
    billingType: ASAAS_BILLING_TYPES.PIX,
  });
}

// Stores the confirmed charge of the running period and the confirmed upgrade charge of the trainer's subscription.
export function seedPeriodAndUpgradeCharges(world, trainerId, upgradePaymentId = UPGRADE_PAYMENT_ID) {
  seedConfirmedCharge(world, trainerId, { asaasPaymentId: PERIOD_PAYMENT_ID, amount: LIST_PRICES.PRO.monthly, dueDate: PERIOD_START });
  seedConfirmedCharge(world, trainerId, { asaasPaymentId: upgradePaymentId, amount: UPGRADE_CHARGE_AMOUNT, dueDate: UPGRADED_AT });
}

// Id of the student in the given position of the recency order (1 trained most recently).
function studentIdAt(position) {
  return `student-${String(position).padStart(STUDENT_NUMBER_WIDTH, '0')}`;
}

// Seeds `count` active students of the trainer, each one having trained a day before the previous one.
export function seedActiveStudents(world, trainerId, count) {
  for (let position = 1; position <= count; position += 1) {
    seedStudent(world, trainerId, studentIdAt(position), { lastWorkoutAt: new Date(UPGRADED_AT.getTime() - position * DAY_MS) });
  }
}

// Sorted ids of the `count` students who trained most recently among the ones `seedActiveStudents` created.
export function mostRecentStudentIds(count) {
  return Array.from({ length: count }, (_, index) => studentIdAt(index + 1)).sort();
}

// Builds a spy-only prisma for the upgrade paths that run with platform billing off, where the exact call shape is the contract.
export function createUpgradeSpyPrisma(rows) {
  return {
    ...createSpyPrisma(rows),
    trainerStudent: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
}
