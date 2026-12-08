import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { AppError } from '../../src/errors/app-error.js';
import { cancelAtPeriodEnd, changeTier, createCheckout } from '../../src/services/asaas-subscription-service.js';
import { deleteAsaasSubscription, parseUpgradeReference } from '../../src/services/platform-checkout-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_MINIMUM_CHARGE,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  LIST_PRICES,
  VALID_CNPJ,
  VALID_CPF,
  activeStudentIds,
  enableBilling,
  restoreBillingConfig,
  seedStudent,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, STARTER, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const { PIX } = ASAAS_BILLING_TYPES;
const PERIOD_START = new Date('2027-04-01T12:00:00.000Z');
const PERIOD_END = new Date('2027-05-01T12:00:00.000Z');
const ONE_DAY_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - DAY_MS);
const TWO_DAYS_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - 2 * DAY_MS);
const THREE_DAYS_BEFORE_PERIOD_END = new Date(PERIOD_END.getTime() - 3 * DAY_MS);
const BEFORE_BETA_END = new Date('2027-01-10T15:00:00.000Z');
const ASAAS_CUSTOMER_ID = 'cus_checkout_1';
const PAID_SUBSCRIPTION_ID = 'sub_paid_1';
const PENDING_SUBSCRIPTION_ID = 'sub_pending_1';
const NEW_SUBSCRIPTION_ID = 'sub_new_1';
const FIRST_PAYMENT_ID = 'pay_first_1';
const FIRST_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_first_1';
const UPGRADE_PAYMENT_ID = 'pay_upgrade_1';
const UPGRADE_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_upgrade_1';
const ASAAS_NOT_FOUND = 404;
const ASAAS_SERVER_ERROR = 500;
const UNKNOWN_TRAINER_ID = 'trainer-unknown';
const STARTER_CAP = 10;
const STUDENTS_ON_STARTER = { active: STARTER_CAP, blocked: 2 };
const ALREADY_ON_TIER = { error: 'ALREADY_ON_TIER', messageCode: 'platformPlan.alreadyOnTier', httpStatus: 409 };
const INVALID_TIER = { error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier', httpStatus: 400 };
const TRAINER_NOT_FOUND = { error: 'TRAINER_NOT_FOUND', messageCode: 'trainer.notFound', httpStatus: 404 };
const CLEARED_CHECKOUT = {
  asaasSubscriptionId: null,
  checkoutPendingSince: null,
  billingCycle: null,
  priceAmount: null,
  founderPricing: false,
  cancelAtPeriodEnd: false,
};

// Builds the error the Asaas client throws for a non-2xx answer.
function asaasError(asaasStatus) {
  return new AppError({
    httpStatus: 502,
    error: 'ASAAS_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    message: `Asaas API returned ${asaasStatus}`,
    details: { asaasStatus },
  });
}

// Matches the AppError built from a PLATFORM_PLAN_ERRORS definition.
function planError(definition) {
  return { error: definition.code, messageCode: definition.messageCode, httpStatus: definition.status };
}

describe('platform-checkout-service with platform billing on', () => {
  let world;
  let trainerId;
  let httpClient;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

  const seedPaidPlan = (tier, priceAmount, overrides = {}) =>
    seedPlan({
      tier,
      status: ACTIVE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: PAID_SUBSCRIPTION_ID,
      billingCycle: MONTHLY,
      priceAmount,
      cpfCnpj: VALID_CPF,
      currentPeriodStart: PERIOD_START,
      currentPeriodEnd: PERIOD_END,
      ...overrides,
    });

  const seedPendingCheckout = (overrides = {}) =>
    seedPlan({
      tier: FREE,
      status: ACTIVE,
      asaasCustomerId: ASAAS_CUSTOMER_ID,
      asaasSubscriptionId: PENDING_SUBSCRIPTION_ID,
      checkoutPendingSince: new Date(Date.now() - DAY_MS / 2),
      billingCycle: MONTHLY,
      priceAmount: LIST_PRICES.PRO.monthly,
      cpfCnpj: VALID_CPF,
      ...overrides,
    });

  const seedStudents = ({ active, blocked }) => {
    for (let index = 0; index < active + blocked; index += 1) {
      seedStudent(world, trainerId, `student-${String(index + 1).padStart(2, '0')}`, { activeOnPlan: index < active });
    }
  };

  const change = (tier) => changeTier(world.prisma, ASAAS_CONFIG, httpClient, trainerId, tier);

  const cancel = () => cancelAtPeriodEnd(world.prisma, ASAAS_CONFIG, httpClient, trainerId);

  const checkout = (overrides = {}) =>
    createCheckout(world.prisma, ASAAS_CONFIG, httpClient, {
      trainerId,
      tier: PRO,
      billingType: PIX,
      billingCycle: MONTHLY,
      cpfCnpj: VALID_CPF,
      ...overrides,
    });

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const lastSubscriptionUpdate = () => asaasClient.updateSubscription.mock.calls.at(-1);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(BEFORE_BETA_END);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling({ betaEndDate: BETA_END_DATE });
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: NEW_SUBSCRIPTION_ID });
    asaasClient.updateSubscription.mockResolvedValue({ id: PAID_SUBSCRIPTION_ID });
    asaasClient.getSubscription.mockResolvedValue({ id: PAID_SUBSCRIPTION_ID, billingType: PIX });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.createPayment.mockResolvedValue({ id: UPGRADE_PAYMENT_ID, invoiceUrl: UPGRADE_PAYMENT_URL });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [{ id: FIRST_PAYMENT_ID, invoiceUrl: FIRST_PAYMENT_URL }] });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: 'QR', payload: 'PIX-COPY-PASTE' });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('change: upgrade whose prorated amount is under the Asaas minimum charge', () => {
    beforeEach(() => {
      vi.setSystemTime(ONE_DAY_BEFORE_PERIOD_END);
      seedPaidPlan(STARTER, LIST_PRICES.STARTER.monthly);
      seedStudents(STUDENTS_ON_STARTER);
    });

    it('should answer the new tier applied at once with no payment links and amount 0', async () => {
      const result = await change(PRO);

      expect(result).toEqual({ tier: PRO, pendingTier: null, checkoutUrl: null, qrCode: null, pixCopyPaste: null, amount: 0 });
    });

    it('should not create a one-off charge at Asaas', async () => {
      await change(PRO);

      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should store the new tier and its price with no pending tier', async () => {
      await change(PRO);

      expect(storedSubscription()).toMatchObject({
        tier: PRO,
        pendingTier: null,
        priceAmount: LIST_PRICES.PRO.monthly,
        founderPricing: false,
        asaasSubscriptionId: PAID_SUBSCRIPTION_ID,
      });
    });

    it('should bill the next renewals of the Asaas subscription at the new price and tier', async () => {
      await change(PRO);

      expect(asaasClient.updateSubscription).toHaveBeenCalledOnce();
      expect(lastSubscriptionUpdate()).toEqual([
        httpClient,
        ASAAS_CONFIG,
        PAID_SUBSCRIPTION_ID,
        { value: LIST_PRICES.PRO.monthly, externalReference: `tier:${PRO}:trainer:${trainerId}`, updatePendingPayments: true },
      ]);
    });

    it('should reactivate the blocked students at once', async () => {
      await change(PRO);

      expect(activeStudentIds(world, trainerId)).toHaveLength(STUDENTS_ON_STARTER.active + STUDENTS_ON_STARTER.blocked);
    });
  });

  describe('change: boundary of the Asaas minimum charge', () => {
    it('should apply the upgrade at once when the prorated difference is just under the minimum', async () => {
      vi.setSystemTime(TWO_DAYS_BEFORE_PERIOD_END);
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      const result = await change(PLATINUM);

      expect(result).toMatchObject({ tier: PLATINUM, pendingTier: null, amount: 0 });
      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should still charge when the prorated difference is exactly the minimum', async () => {
      vi.setSystemTime(THREE_DAYS_BEFORE_PERIOD_END);
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      const result = await change(PLATINUM);

      expect(result).toMatchObject({ tier: PRO, pendingTier: PLATINUM, amount: ASAAS_MINIMUM_CHARGE });
      expect(asaasClient.createPayment.mock.calls[0][2]).toMatchObject({
        value: ASAAS_MINIMUM_CHARGE,
        externalReference: `upgrade:${PLATINUM}:trainer:${trainerId}`,
      });
    });

    it('should keep the founder price of the new tier when a founder upgrade is applied at once', async () => {
      vi.setSystemTime(ONE_DAY_BEFORE_PERIOD_END);
      seedPaidPlan(PRO, FOUNDER_PRICES.PRO.monthly, { founderPricing: true });

      await change(PLATINUM);

      expect(storedSubscription()).toMatchObject({
        tier: PLATINUM,
        priceAmount: FOUNDER_PRICES.PLATINUM.monthly,
        founderPricing: true,
      });
      expect(lastSubscriptionUpdate()[3].value).toBe(FOUNDER_PRICES.PLATINUM.monthly);
    });
  });

  describe('change: asking for the current tier', () => {
    beforeEach(() => {
      vi.setSystemTime(new Date(PERIOD_START.getTime() + 10 * DAY_MS));
    });

    it('should cancel a pending downgrade and answer the tier with no pending tier', async () => {
      seedPaidPlan(PLATINUM, LIST_PRICES.PLATINUM.monthly, { pendingTier: PRO });

      const result = await change(PLATINUM);

      expect(result).toEqual({ tier: PLATINUM, pendingTier: null });
      expect(storedSubscription()).toMatchObject({ tier: PLATINUM, pendingTier: null });
    });

    it('should point the Asaas subscription back at the current tier and its price', async () => {
      seedPaidPlan(PLATINUM, LIST_PRICES.PLATINUM.monthly, { pendingTier: PRO });

      await change(PLATINUM);

      expect(lastSubscriptionUpdate().slice(2)).toEqual([
        PAID_SUBSCRIPTION_ID,
        {
          value: LIST_PRICES.PLATINUM.monthly,
          externalReference: `tier:${PLATINUM}:trainer:${trainerId}`,
          updatePendingPayments: true,
        },
      ]);
    });

    it('should cancel a pending upgrade without creating a charge', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly, { pendingTier: PLATINUM });

      const result = await change(PRO);

      expect(result).toEqual({ tier: PRO, pendingTier: null });
      expect(asaasClient.createPayment).not.toHaveBeenCalled();
    });

    it('should restore the founder price of a founder subscription', async () => {
      seedPaidPlan(PLATINUM, FOUNDER_PRICES.PLATINUM.monthly, { founderPricing: true, pendingTier: PRO });

      await change(PLATINUM);

      expect(lastSubscriptionUpdate()[3].value).toBe(FOUNDER_PRICES.PLATINUM.monthly);
    });

    it('should answer 409 alreadyOnTier when no change is pending', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      await expect(change(PRO)).rejects.toMatchObject(ALREADY_ON_TIER);
    });

    it('should not touch Asaas or the row when no change is pending', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      await change(PRO).catch(() => {});

      expect(asaasClient.updateSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ tier: PRO, pendingTier: null });
    });
  });

  describe('change: rows that cannot change tier', () => {
    it('should answer 409 for a checkout that was never paid', async () => {
      seedPendingCheckout();

      await expect(change(PLATINUM)).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION));
    });

    it('should answer 409 for a BETA row linked to Asaas, which has no paid tier to change from', async () => {
      seedPaidPlan(BETA, FOUNDER_PRICES.PRO.monthly, { founderPricing: true });

      await expect(change(PLATINUM)).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION));
    });

    it('should answer 400 invalidTier for a tier that cannot be bought', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      await expect(change(BETA)).rejects.toMatchObject(INVALID_TIER);
    });
  });

  describe('cancel on an unpaid checkout', () => {
    it('should answer cancelAtPeriodEnd false', async () => {
      seedPendingCheckout();

      await expect(cancel()).resolves.toEqual({ cancelAtPeriodEnd: false });
    });

    it('should delete the pending subscription at Asaas instead of scheduling its end', async () => {
      seedPendingCheckout();

      await cancel();

      expect(asaasClient.deleteSubscription).toHaveBeenCalledOnce();
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_SUBSCRIPTION_ID);
      expect(asaasClient.cancelSubscriptionAtNextCycle).not.toHaveBeenCalled();
    });

    it('should clear the checkout from the row and keep the tier and the customer', async () => {
      seedPendingCheckout();

      await cancel();

      expect(storedSubscription()).toMatchObject({ ...CLEARED_CHECKOUT, tier: FREE, asaasCustomerId: ASAAS_CUSTOMER_ID });
    });

    it('should count a subscription Asaas no longer knows as deleted', async () => {
      seedPendingCheckout();
      asaasClient.deleteSubscription.mockRejectedValue(asaasError(ASAAS_NOT_FOUND));

      await expect(cancel()).resolves.toEqual({ cancelAtPeriodEnd: false });
      expect(storedSubscription().asaasSubscriptionId).toBeNull();
    });

    it('should keep the checkout on the row when Asaas fails to delete it', async () => {
      seedPendingCheckout();
      asaasClient.deleteSubscription.mockRejectedValue(asaasError(ASAAS_SERVER_ERROR));

      await expect(cancel()).rejects.toMatchObject({ details: { asaasStatus: ASAAS_SERVER_ERROR } });
      expect(storedSubscription().asaasSubscriptionId).toBe(PENDING_SUBSCRIPTION_ID);
    });

    it('should delete the scheduled first charge of a BETA trainer and keep BETA', async () => {
      seedPendingCheckout({
        tier: BETA,
        priceAmount: FOUNDER_PRICES.PRO.monthly,
        founderPricing: true,
        founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
      });

      const result = await cancel();

      expect(result).toEqual({ cancelAtPeriodEnd: false });
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_SUBSCRIPTION_ID);
      expect(storedSubscription()).toMatchObject({ ...CLEARED_CHECKOUT, tier: BETA });
    });

    it('should keep the founder window of a BETA trainer who cancels the scheduled charge', async () => {
      seedPendingCheckout({ tier: BETA, founderPricing: true, founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA });

      await cancel();

      expect(storedSubscription().founderEligibleUntil).toEqual(FOUNDER_EXPIRY_AFTER_BETA);
    });
  });

  describe('cancel on a paid subscription', () => {
    it('should still schedule the end of the period and never delete the subscription', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      const result = await cancel();

      expect(result).toMatchObject({ cancelAtPeriodEnd: true });
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(storedSubscription()).toMatchObject({ cancelAtPeriodEnd: true, asaasSubscriptionId: PAID_SUBSCRIPTION_ID });
    });
  });

  describe('checkout: replacing a pending checkout', () => {
    beforeEach(() => {
      seedPendingCheckout();
    });

    it('should delete the pending Asaas subscription before creating the new one', async () => {
      await checkout({ tier: PLATINUM });

      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_SUBSCRIPTION_ID);
      expect(asaasClient.deleteSubscription.mock.invocationCallOrder[0]).toBeLessThan(
        asaasClient.createSubscription.mock.invocationCallOrder[0],
      );
    });

    it('should store the new checkout in place of the old one', async () => {
      await checkout({ tier: PLATINUM });

      expect(storedSubscription()).toMatchObject({
        asaasSubscriptionId: NEW_SUBSCRIPTION_ID,
        priceAmount: LIST_PRICES.PLATINUM.monthly,
        checkoutPendingSince: BEFORE_BETA_END,
      });
    });

    it('should create the new checkout when Asaas no longer knows the old one', async () => {
      asaasClient.deleteSubscription.mockRejectedValue(asaasError(ASAAS_NOT_FOUND));

      const result = await checkout({ tier: PLATINUM });

      expect(result.subscriptionId).toBe(NEW_SUBSCRIPTION_ID);
    });

    it('should not create a second subscription when the old one cannot be deleted', async () => {
      asaasClient.deleteSubscription.mockRejectedValue(asaasError(ASAAS_SERVER_ERROR));

      await expect(checkout({ tier: PLATINUM })).rejects.toMatchObject({ details: { asaasStatus: ASAAS_SERVER_ERROR } });
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
      expect(storedSubscription().asaasSubscriptionId).toBe(PENDING_SUBSCRIPTION_ID);
    });

    it('should reuse the Asaas customer without sending the unchanged CPF again', async () => {
      await checkout({ tier: PLATINUM });

      expect(asaasClient.createCustomer).not.toHaveBeenCalled();
      expect(asaasClient.updateCustomer).not.toHaveBeenCalled();
      expect(asaasClient.createSubscription.mock.calls[0][2].customer).toBe(ASAAS_CUSTOMER_ID);
    });

    it('should send a different tax id to the existing Asaas customer and store it', async () => {
      await checkout({ tier: PLATINUM, cpfCnpj: VALID_CNPJ });

      expect(asaasClient.updateCustomer).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, ASAAS_CUSTOMER_ID, { cpfCnpj: VALID_CNPJ });
      expect(storedSubscription().cpfCnpj).toBe(VALID_CNPJ);
    });
  });

  describe('checkout: no first checkout to delete', () => {
    it('should not delete anything at Asaas for a trainer without an Asaas subscription', async () => {
      seedPlan({ tier: FREE });

      await checkout();

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should create the FREE row a trainer without a subscription starts from', async () => {
      seedPlan(null);

      await checkout();

      expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, asaasSubscriptionId: NEW_SUBSCRIPTION_ID });
    });
  });

  describe('checkout: tier already held', () => {
    it('should let a trainer on the DIAMOND trial check out DIAMOND', async () => {
      seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(BEFORE_BETA_END.getTime() + 5 * DAY_MS) });

      const result = await checkout({ tier: DIAMOND });

      expect(result).toMatchObject({ subscriptionId: NEW_SUBSCRIPTION_ID, amount: LIST_PRICES.DIAMOND.monthly });
      expect(asaasClient.createSubscription.mock.calls[0][2]).toMatchObject({
        value: LIST_PRICES.DIAMOND.monthly,
        externalReference: `tier:${DIAMOND}:trainer:${trainerId}`,
      });
    });

    it('should keep the trial running until the checkout is paid', async () => {
      seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(BEFORE_BETA_END.getTime() + 5 * DAY_MS) });

      await checkout({ tier: DIAMOND });

      expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: TRIALING, checkoutPendingSince: BEFORE_BETA_END });
    });
  });

  describe('checkout: 409 checkoutAlreadyActive only for a paid subscription on a purchasable tier', () => {
    it('should answer 409 for a paid subscription even when the same tier is asked', async () => {
      seedPaidPlan(PRO, LIST_PRICES.PRO.monthly);

      await expect(checkout({ tier: PRO })).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE));
      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
    });

    it('should not answer 409 for a pending checkout', async () => {
      seedPendingCheckout();

      await expect(checkout()).resolves.toMatchObject({ subscriptionId: NEW_SUBSCRIPTION_ID });
    });

    it('should not answer 409 for a FREE row that still points at an old Asaas subscription', async () => {
      seedPlan({ tier: FREE, asaasCustomerId: ASAAS_CUSTOMER_ID, asaasSubscriptionId: PAID_SUBSCRIPTION_ID, cpfCnpj: VALID_CPF });

      await expect(checkout()).resolves.toMatchObject({ subscriptionId: NEW_SUBSCRIPTION_ID });
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PAID_SUBSCRIPTION_ID);
    });

    it('should let a BETA trainer replace the first charge they scheduled', async () => {
      seedPendingCheckout({ tier: BETA, founderPricing: true, priceAmount: FOUNDER_PRICES.PRO.monthly });

      await expect(checkout({ tier: PLATINUM })).resolves.toMatchObject({ amount: FOUNDER_PRICES.PLATINUM.monthly });
      expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_SUBSCRIPTION_ID);
    });
  });

  describe('checkout: founder window of a BETA trainer', () => {
    beforeEach(() => {
      seedPlan({ tier: BETA });
    });

    it('should store founderEligibleUntil as BETA_END_DATE plus the founder grace days', async () => {
      await checkout({ tier: PRO });

      expect(storedSubscription().founderEligibleUntil).toEqual(FOUNDER_EXPIRY_AFTER_BETA);
    });

    it('should store the same founder window when the trainer buys STARTER at list price', async () => {
      await checkout({ tier: STARTER });

      expect(storedSubscription()).toMatchObject({
        founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
        founderPricing: false,
        priceAmount: LIST_PRICES.STARTER.monthly,
      });
    });

    it('should store no founder window when BETA_END_DATE is not configured', async () => {
      enableBilling({ betaEndDate: null });

      await checkout({ tier: PRO });

      expect(storedSubscription().founderEligibleUntil).toBeNull();
    });
  });

  describe('checkout: founder window of other trainers', () => {
    it('should store no founder window for a trainer who never was BETA', async () => {
      seedPlan({ tier: FREE });

      await checkout();

      expect(storedSubscription().founderEligibleUntil).toBeNull();
    });

    it('should keep the founder window of a former BETA trainer who is still inside it', async () => {
      const founderEligibleUntil = new Date(BEFORE_BETA_END.getTime() + 10 * DAY_MS);
      seedPlan({ tier: FREE, founderEligibleUntil });

      await checkout();

      expect(storedSubscription()).toMatchObject({ founderEligibleUntil, founderPricing: true });
    });
  });

  describe('checkout: refused input', () => {
    it('should answer 400 invalidTier for a tier that cannot be bought', async () => {
      seedPlan({ tier: FREE });

      await expect(checkout({ tier: BETA })).rejects.toMatchObject(INVALID_TIER);
    });

    it('should answer 404 trainer.notFound for an unknown trainer', async () => {
      seedPlan({ tier: FREE });

      await expect(checkout({ trainerId: UNKNOWN_TRAINER_ID })).rejects.toMatchObject(TRAINER_NOT_FOUND);
      expect(world.row('platformSubscription', { trainerId: UNKNOWN_TRAINER_ID })).toBeNull();
    });
  });
});

describe('deleteAsaasSubscription', () => {
  const httpClient = vi.fn();

  it('should delete the subscription at Asaas', async () => {
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });

    await deleteAsaasSubscription(ASAAS_CONFIG, httpClient, PENDING_SUBSCRIPTION_ID);

    expect(asaasClient.deleteSubscription).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, PENDING_SUBSCRIPTION_ID);
  });

  it('should resolve when Asaas answers 404 for the subscription', async () => {
    asaasClient.deleteSubscription.mockRejectedValue(asaasError(ASAAS_NOT_FOUND));

    await expect(deleteAsaasSubscription(ASAAS_CONFIG, httpClient, PENDING_SUBSCRIPTION_ID)).resolves.toBeUndefined();
  });

  it('should rethrow any other Asaas failure', async () => {
    const failure = asaasError(ASAAS_SERVER_ERROR);
    asaasClient.deleteSubscription.mockRejectedValue(failure);

    await expect(deleteAsaasSubscription(ASAAS_CONFIG, httpClient, PENDING_SUBSCRIPTION_ID)).rejects.toBe(failure);
  });

  it('should rethrow a failure that carries no Asaas status', async () => {
    const failure = new TypeError('fetch failed');
    asaasClient.deleteSubscription.mockRejectedValue(failure);

    await expect(deleteAsaasSubscription(ASAAS_CONFIG, httpClient, PENDING_SUBSCRIPTION_ID)).rejects.toBe(failure);
  });
});

describe('parseUpgradeReference', () => {
  it.each([
    ['upgrade:PLATINUM:trainer:trainer-a', { tier: 'PLATINUM', trainerId: 'trainer-a' }],
    ['upgrade:PRO:trainer:1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed', { tier: 'PRO', trainerId: '1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed' }],
    ['upgrade:DIAMOND:trainer:a:b', { tier: 'DIAMOND', trainerId: 'a:b' }],
  ])('should read the tier and the trainer out of %s', (reference, expected) => {
    expect(parseUpgradeReference(reference)).toEqual(expected);
  });

  it.each([
    ['a subscription reference', 'tier:PRO:trainer:trainer-a'],
    ['a lowercase tier', 'upgrade:pro:trainer:trainer-a'],
    ['a missing trainer id', 'upgrade:PRO:trainer:'],
    ['a missing tier', 'upgrade::trainer:trainer-a'],
    ['a prefixed reference', 'x-upgrade:PRO:trainer:trainer-a'],
    ['an empty string', ''],
    ['null', null],
    ['undefined', undefined],
  ])('should answer null for %s', (_label, reference) => {
    expect(parseUpgradeReference(reference)).toBeNull();
  });
});
