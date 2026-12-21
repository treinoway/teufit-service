import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as planService from '../../src/services/platform-plan-service.js';
import * as planConstants from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { BETA_END_DATE, DAY_MS, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import { EARLY_PAYMENT_ID, PAID_EARLY_AT, PAID_PERIOD_START, betaRowPaidEarly } from '../helpers/platform-billing-early-paid-beta.js';
import {
  BEFORE_PAYING,
  EIGHT_DAYS_AFTER_PAYING,
  GUARANTEE_DAYS,
  GUARANTEE_ENDS_AT,
  GUARANTEE_MAX_AI_ACTIONS,
  INSIDE_GUARANTEE,
  LAST_INSTANT_OF_GUARANTEE,
  NEXT_CHARGE_ID,
  NOT_ELIGIBLE_WITHOUT_END,
  PAID_AT,
  SECOND_PAYMENT_ID,
  paidPlanRow,
  seedAiActions,
  seedPayment,
} from '../helpers/platform-billing-guarantee-world.js';

const { ASAAS_PAYMENT_STATUSES, PLATFORM_PLAN_TIERS } = planConstants;
const { CONFIRMED, REFUNDED, PENDING, OVERDUE } = ASAAS_PAYMENT_STATUSES;
const { FREE, BETA } = PLATFORM_PLAN_TIERS;
const ONE_OVER_THE_AI_LIMIT = GUARANTEE_MAX_AI_ACTIONS + 1;
const AI_ACTIONS_BEFORE_PAYING = 25;
const UNPAID_STATUSES = [PENDING, OVERDUE];
const SECOND_PAID_ROWS = [
  ['a second CONFIRMED payment (renewal or upgrade charge)', CONFIRMED],
  ['an earlier payment that was REFUNDED', REFUNDED],
];

describe('platform-plan-service: getGuarantee (7-day money-back guarantee)', () => {
  let world;
  let trainerId;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const seedPlan = (subscription = paidPlanRow()) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedPaidPlan = (paymentOverrides = {}) => {
    seedPlan();
    seedPayment(world, storedSubscription().id, paymentOverrides);
  };

  const guaranteeAt = (now, subscription = storedSubscription()) => planService.getGuarantee(world.prisma, subscription, now);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(INSIDE_GUARANTEE);
    world = createBillingWorld();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('constants', () => {
    it('should set the guarantee to 7 days', () => {
      expect(planConstants.GUARANTEE_DAYS).toBe(GUARANTEE_DAYS);
    });

    it('should allow at most 20 iArnold actions inside the guarantee', () => {
      expect(planConstants.GUARANTEE_MAX_AI_ACTIONS).toBe(GUARANTEE_MAX_AI_ACTIONS);
    });
  });

  describe('a paid plan with a single confirmed payment', () => {
    beforeEach(() => {
      seedPaidPlan();
    });

    it('should be eligible two days after paying', async () => {
      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should end the guarantee exactly 7 days after paidAt', async () => {
      const guarantee = await guaranteeAt(INSIDE_GUARANTEE);

      expect(guarantee.endsAt).toEqual(GUARANTEE_ENDS_AT);
    });

    it('should answer only eligible and endsAt', async () => {
      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should still be eligible one millisecond before the guarantee ends', async () => {
      await expect(guaranteeAt(LAST_INSTANT_OF_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should not be eligible exactly when the guarantee ends', async () => {
      await expect(guaranteeAt(GUARANTEE_ENDS_AT)).resolves.toMatchObject({ eligible: false });
    });

    it('should not be eligible 8 days after paying, still answering when it ended', async () => {
      await expect(guaranteeAt(EIGHT_DAYS_AFTER_PAYING)).resolves.toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should use the current time when no instant is given', async () => {
      vi.setSystemTime(EIGHT_DAYS_AFTER_PAYING);

      await expect(planService.getGuarantee(world.prisma, storedSubscription())).resolves.toMatchObject({ eligible: false });
    });

    it('should stay eligible when the cancellation was already scheduled', async () => {
      await world.prisma.platformSubscription.update({ where: { trainerId }, data: { cancelAtPeriodEnd: true } });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it.each(UNPAID_STATUSES)('should stay eligible next to a %s charge that was never paid', async (status) => {
      seedPayment(world, storedSubscription().id, { asaasPaymentId: NEXT_CHARGE_ID, status, paidAt: null });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: true, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should ignore the payments of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: paidPlanRow({ asaasSubscriptionId: 'sub_guarantee_other' }) });
      const otherSubscription = world.row('platformSubscription', { trainerId: other.trainerId });
      seedPayment(world, otherSubscription.id, { asaasPaymentId: SECOND_PAYMENT_ID });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });
  });

  describe('iArnold use since the payment', () => {
    beforeEach(() => {
      seedPaidPlan();
    });

    it('should be eligible with exactly 20 actions since paying', async () => {
      seedAiActions(world, trainerId, GUARANTEE_MAX_AI_ACTIONS, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should not be eligible with 21 actions since paying, still answering when the guarantee ends', async () => {
      seedAiActions(world, trainerId, ONE_OVER_THE_AI_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual({ eligible: false, endsAt: GUARANTEE_ENDS_AT });
    });

    it('should not count the actions made before paying', async () => {
      seedAiActions(world, trainerId, AI_ACTIONS_BEFORE_PAYING, BEFORE_PAYING);
      seedAiActions(world, trainerId, GUARANTEE_MAX_AI_ACTIONS, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });

    it('should count an action made at the very instant of the payment', async () => {
      seedAiActions(world, trainerId, GUARANTEE_MAX_AI_ACTIONS, INSIDE_GUARANTEE);
      seedAiActions(world, trainerId, 1, PAID_AT);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should not count the actions of another trainer', async () => {
      const other = seedTrainer(world, { key: 'b', subscription: null });
      seedAiActions(world, other.trainerId, ONE_OVER_THE_AI_LIMIT, INSIDE_GUARANTEE);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: true });
    });
  });

  describe('a trainer who already paid more than once or was refunded before', () => {
    it.each(SECOND_PAID_ROWS)('should not be eligible with %s', async (_label, status) => {
      seedPaidPlan();
      seedPayment(world, storedSubscription().id, { asaasPaymentId: SECOND_PAYMENT_ID, status, paidAt: BEFORE_PAYING });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should not be eligible when the only payment was refunded', async () => {
      seedPaidPlan({ status: REFUNDED });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });
  });

  describe('rows with nothing paid to give back', () => {
    it('should not be eligible when the confirmed payment has no paidAt', async () => {
      seedPaidPlan({ paidAt: null });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should not be eligible without any payment row', async () => {
      seedPlan();

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should not be eligible while the checkout is still unpaid', async () => {
      seedPlan(paidPlanRow({ tier: FREE, checkoutPendingSince: PAID_AT }));
      seedPayment(world, storedSubscription().id, { status: PENDING, paidAt: null });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should not be eligible for a pending checkout even next to an old confirmed payment', async () => {
      seedPlan(paidPlanRow({ tier: FREE, checkoutPendingSince: INSIDE_GUARANTEE }));
      seedPayment(world, storedSubscription().id);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should not be eligible on a row without an Asaas subscription', async () => {
      seedPlan(paidPlanRow({ tier: FREE, asaasSubscriptionId: null }));
      seedPayment(world, storedSubscription().id);

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toMatchObject({ eligible: false });
    });

    it('should not be eligible for a BETA row that never checked out', async () => {
      seedPlan({ tier: BETA });

      await expect(guaranteeAt(INSIDE_GUARANTEE)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });

    it('should not be eligible for a trainer without a subscription row', async () => {
      await expect(guaranteeAt(INSIDE_GUARANTEE, null)).resolves.toEqual(NOT_ELIGIBLE_WITHOUT_END);
    });
  });

  describe('a BETA row that paid its first charge early', () => {
    beforeEach(() => {
      seedPlan(betaRowPaidEarly());
      seedPayment(world, storedSubscription().id, { asaasPaymentId: EARLY_PAYMENT_ID, dueDate: PAID_PERIOD_START, paidAt: PAID_EARLY_AT });
    });

    it('should be eligible inside the 7 days after the early payment', async () => {
      await expect(guaranteeAt(new Date(PAID_EARLY_AT.getTime() + DAY_MS))).resolves.toEqual({
        eligible: true,
        endsAt: new Date(PAID_EARLY_AT.getTime() + GUARANTEE_DAYS * DAY_MS),
      });
    });

    it('should not be eligible 8 days after the early payment', async () => {
      await expect(guaranteeAt(new Date(PAID_EARLY_AT.getTime() + (GUARANTEE_DAYS + 1) * DAY_MS))).resolves.toMatchObject({
        eligible: false,
      });
    });
  });
});
