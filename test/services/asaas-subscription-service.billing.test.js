import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { createCheckout } from '../../src/services/asaas-subscription-service.js';
import { getTrainerPlan } from '../../src/services/platform-plan-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FIRST_CHARGE_DATE_AFTER_BETA,
  FOUNDER_PRICES,
  INVALID_CPF_CHECK_DIGITS,
  INVALID_CPF_REPEATED,
  LIST_PRICES,
  VALID_CNPJ,
  VALID_CPF,
  VALID_CPF_FORMATTED,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const STARTER = 'STARTER';
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { PIX, CREDIT_CARD } = ASAAS_BILLING_TYPES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const NOW = new Date('2027-01-10T15:00:00.000Z');
const TODAY = '2027-01-10';
const ASAAS_CUSTOMER_ID = 'cus_checkout_1';
const NEW_SUBSCRIPTION_ID = 'sub_checkout_new_1';
const PAID_SUBSCRIPTION_ID = 'sub_checkout_paid_1';
const FIRST_PAYMENT_ID = 'pay_first_1';
const FIRST_PAYMENT_URL = 'https://sandbox.asaas.com/i/pay_first_1';
const PIX_QR_IMAGE = 'iVBORw0KGgoAAAANSUhEUgAA';
const PIX_COPY_PASTE = '00020126580014br.gov.bcb.pix0136a1b2c3d4520400005303986540549.905802BR';
const DECOY_URL = 'https://decoy.example.com/subscription-object';
// One [tier, cycle, founder price] row per discounted tier and billing cycle.
const FOUNDER_CASES = Object.entries(FOUNDER_PRICES).flatMap(([tier, prices]) => [
  [tier, MONTHLY, prices.monthly],
  [tier, YEARLY, prices.yearly],
]);

// Keeps only the digits of a CPF/CNPJ so formatted and bare values compare equal.
function digitsOf(value) {
  return String(value ?? '').replace(/\D/g, '');
}

// Matches the AppError built from a PLATFORM_PLAN_ERRORS definition.
function planError(definition) {
  return expect.objectContaining({
    error: definition.code,
    messageCode: definition.messageCode,
    httpStatus: definition.status,
  });
}

describe('createCheckout with platform billing on', () => {
  let world;
  let trainerId;
  let httpClient;

  const seedPlan = (subscription) => {
    ({ trainerId } = seedTrainer(world, { subscription }));
  };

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

  const subscriptionPayload = () => asaasClient.createSubscription.mock.calls[0][2];

  const taxIdsSentToAsaas = () => [
    ...asaasClient.createCustomer.mock.calls.map(([, , payload]) => digitsOf(payload.cpfCnpj)),
    ...asaasClient.updateCustomer.mock.calls.map(([, , , updates]) => digitsOf(updates.cpfCnpj)),
  ];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    httpClient = vi.fn();
    enableBilling({ betaEndDate: BETA_END_DATE });
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.getCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.updateCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: NEW_SUBSCRIPTION_ID, invoiceUrl: DECOY_URL, qrCode: 'DECOY' });
    asaasClient.listSubscriptionPayments.mockResolvedValue({
      data: [{ id: FIRST_PAYMENT_ID, invoiceUrl: FIRST_PAYMENT_URL, dueDate: TODAY, status: 'PENDING' }],
    });
    asaasClient.getPaymentPixQrCode.mockResolvedValue({ encodedImage: PIX_QR_IMAGE, payload: PIX_COPY_PASTE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe('CPF/CNPJ', () => {
    beforeEach(() => {
      seedPlan({ tier: FREE });
    });

    it('should create the Asaas customer with the cpfCnpj of the body', async () => {
      await checkout({ cpfCnpj: VALID_CPF });

      expect(taxIdsSentToAsaas()).toEqual([VALID_CPF]);
    });

    it('should store the cpfCnpj on the subscription row', async () => {
      await checkout({ cpfCnpj: VALID_CPF });

      expect(digitsOf(storedSubscription().cpfCnpj)).toBe(VALID_CPF);
    });

    it.each([
      ['a formatted CPF', VALID_CPF_FORMATTED, VALID_CPF],
      ['a CNPJ', VALID_CNPJ, VALID_CNPJ],
    ])('should accept %s', async (_label, cpfCnpj, digits) => {
      await checkout({ cpfCnpj });

      expect(taxIdsSentToAsaas()).toEqual([digits]);
    });

    it.each([
      ['wrong check digits', INVALID_CPF_CHECK_DIGITS],
      ['a repeated digit', INVALID_CPF_REPEATED],
      ['letters', 'not-a-tax-id'],
      ['too few digits', '1234567'],
      ['an empty string', ''],
    ])('should answer 400 invalidTaxId for a cpfCnpj with %s', async (_label, cpfCnpj) => {
      await expect(checkout({ cpfCnpj })).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.INVALID_TAX_ID));
    });

    it('should answer 400 invalidTaxId when no cpfCnpj is sent and none is stored', async () => {
      await expect(checkout({ cpfCnpj: undefined })).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.INVALID_TAX_ID));
    });

    it('should not call Asaas when the cpfCnpj is invalid', async () => {
      await checkout({ cpfCnpj: INVALID_CPF_CHECK_DIGITS }).catch(() => {});

      expect(asaasClient.createCustomer).not.toHaveBeenCalled();
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
    });

    it('should send the cpfCnpj to an Asaas customer that was created without one', async () => {
      await world.prisma.platformSubscription.update({ where: { trainerId }, data: { asaasCustomerId: ASAAS_CUSTOMER_ID } });

      await checkout({ cpfCnpj: VALID_CPF });

      expect(taxIdsSentToAsaas()).toEqual([VALID_CPF]);
    });
  });

  describe('stored CPF/CNPJ', () => {
    it('should reuse the stored cpfCnpj when the body has none', async () => {
      seedPlan({ tier: FREE, asaasCustomerId: ASAAS_CUSTOMER_ID, cpfCnpj: VALID_CPF });

      await checkout({ cpfCnpj: undefined });

      expect(asaasClient.createSubscription).toHaveBeenCalledOnce();
    });
  });

  describe('cycle and price', () => {
    beforeEach(() => {
      seedPlan({ tier: FREE });
    });

    it('should default to a MONTHLY subscription at the monthly list price', async () => {
      await checkout({ billingCycle: undefined });

      expect(subscriptionPayload()).toMatchObject({ cycle: MONTHLY, value: LIST_PRICES.PRO.monthly });
    });

    it('should create a YEARLY subscription at the yearly list price', async () => {
      await checkout({ billingCycle: YEARLY });

      expect(subscriptionPayload()).toMatchObject({ cycle: YEARLY, value: LIST_PRICES.PRO.yearly });
    });

    it.each([
      [MONTHLY, LIST_PRICES.STARTER.monthly],
      [YEARLY, LIST_PRICES.STARTER.yearly],
    ])('should sell STARTER on the %s cycle at %d', async (billingCycle, value) => {
      await checkout({ tier: STARTER, billingCycle });

      expect(subscriptionPayload()).toMatchObject({ cycle: billingCycle, value });
    });

    it('should charge the customer of the trainer with the chosen billing type starting today', async () => {
      await checkout({ billingType: CREDIT_CARD });

      expect(subscriptionPayload()).toMatchObject({
        customer: ASAAS_CUSTOMER_ID,
        billingType: CREDIT_CARD,
        nextDueDate: TODAY,
      });
    });

    it('should store the cycle, the price and the pending checkout on the row', async () => {
      await checkout({ billingCycle: YEARLY });

      expect(storedSubscription()).toMatchObject({
        asaasSubscriptionId: NEW_SUBSCRIPTION_ID,
        billingCycle: YEARLY,
        founderPricing: false,
      });
      expect(Number(storedSubscription().priceAmount)).toBe(LIST_PRICES.PRO.yearly);
      expect(storedSubscription().checkoutPendingSince?.getTime()).toBe(NOW.getTime());
    });

    it('should not change the tier before the payment is confirmed', async () => {
      await checkout();

      expect(storedSubscription().tier).toBe(FREE);
    });
  });

  describe('payment link from the first payment', () => {
    beforeEach(() => {
      seedPlan({ tier: FREE });
    });

    it('should build the Pix response from the first payment of the subscription', async () => {
      const result = await checkout({ billingType: PIX });

      expect(result).toEqual({
        checkoutUrl: FIRST_PAYMENT_URL,
        qrCode: PIX_QR_IMAGE,
        pixCopyPaste: PIX_COPY_PASTE,
        dueDate: TODAY,
        firstChargeDate: TODAY,
        amount: LIST_PRICES.PRO.monthly,
        billingCycle: MONTHLY,
        subscriptionId: NEW_SUBSCRIPTION_ID,
      });
    });

    it('should read the first payment and its Pix QR code from Asaas', async () => {
      await checkout({ billingType: PIX });

      expect(asaasClient.listSubscriptionPayments).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, NEW_SUBSCRIPTION_ID);
      expect(asaasClient.getPaymentPixQrCode).toHaveBeenCalledWith(httpClient, ASAAS_CONFIG, FIRST_PAYMENT_ID);
    });

    it('should return the invoice link and no Pix data for a credit card checkout', async () => {
      const result = await checkout({ billingType: CREDIT_CARD });

      expect(result).toMatchObject({ checkoutUrl: FIRST_PAYMENT_URL, qrCode: null, pixCopyPaste: null });
      expect(asaasClient.getPaymentPixQrCode).not.toHaveBeenCalled();
    });

    it('should answer null links when Asaas has not generated the first payment yet', async () => {
      asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });

      const result = await checkout({ billingType: PIX });

      expect(result).toMatchObject({
        checkoutUrl: null,
        qrCode: null,
        pixCopyPaste: null,
        subscriptionId: NEW_SUBSCRIPTION_ID,
      });
    });
  });

  describe('founder price', () => {
    it.each(FOUNDER_CASES)('should charge a BETA trainer the founder price for %s %s (%d)', async (tier, billingCycle, price) => {
      seedPlan({ tier: BETA });

      await checkout({ tier, billingCycle });

      expect(subscriptionPayload().value).toBeCloseTo(price, 2);
    });

    it('should send the founder price as the value and never a discount object', async () => {
      seedPlan({ tier: BETA });

      await checkout({ tier: PLATINUM });

      expect(subscriptionPayload()).not.toHaveProperty('discount');
    });

    it('should store the founder price and founderPricing true on the row', async () => {
      seedPlan({ tier: BETA });

      await checkout({ tier: DIAMOND, billingCycle: YEARLY });

      expect(storedSubscription()).toMatchObject({ founderPricing: true, billingCycle: YEARLY });
      expect(Number(storedSubscription().priceAmount)).toBeCloseTo(FOUNDER_PRICES.DIAMOND.yearly, 2);
    });

    it('should return the founder price as the checkout amount', async () => {
      seedPlan({ tier: BETA });

      const result = await checkout({ tier: PRO });

      expect(result.amount).toBeCloseTo(FOUNDER_PRICES.PRO.monthly, 2);
    });

    it('should charge the founder price to a former BETA trainer inside the 30-day window', async () => {
      seedPlan({ tier: FREE, founderEligibleUntil: new Date(NOW.getTime() + 2 * DAY_MS) });

      await checkout({ tier: PRO });

      expect(subscriptionPayload().value).toBeCloseTo(FOUNDER_PRICES.PRO.monthly, 2);
      expect(storedSubscription().founderPricing).toBe(true);
    });

    it('should charge the list price once the founder window has expired', async () => {
      seedPlan({ tier: FREE, founderEligibleUntil: new Date(NOW.getTime() - DAY_MS) });

      await checkout({ tier: PRO });

      expect(subscriptionPayload().value).toBe(LIST_PRICES.PRO.monthly);
      expect(storedSubscription().founderPricing).toBe(false);
    });

    it('should charge the list price to a trainer on trial who never was BETA', async () => {
      seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(NOW.getTime() + 5 * DAY_MS) });

      await checkout({ tier: PRO });

      expect(subscriptionPayload().value).toBe(LIST_PRICES.PRO.monthly);
      expect(storedSubscription().founderPricing).toBe(false);
    });

    it.each([
      [MONTHLY, LIST_PRICES.STARTER.monthly],
      [YEARLY, LIST_PRICES.STARTER.yearly],
    ])('should charge a BETA trainer the list price for STARTER %s', async (billingCycle, value) => {
      seedPlan({ tier: BETA });

      await checkout({ tier: STARTER, billingCycle });

      expect(subscriptionPayload().value).toBe(value);
      expect(storedSubscription().founderPricing).toBe(false);
    });
  });

  describe('BETA trainer checking out before BETA_END_DATE', () => {
    beforeEach(() => {
      seedPlan({ tier: BETA });
    });

    it('should schedule the first charge for BETA_END_DATE + 30 days', async () => {
      await checkout({ tier: PRO });

      expect(subscriptionPayload().nextDueDate).toBe(FIRST_CHARGE_DATE_AFTER_BETA);
    });

    it('should return the deferred date as firstChargeDate', async () => {
      const result = await checkout({ tier: PRO });

      expect(result.firstChargeDate).toBe(FIRST_CHARGE_DATE_AFTER_BETA);
    });

    it('should keep the BETA tier and its limits until the first charge', async () => {
      await checkout({ tier: PRO });

      const plan = await getTrainerPlan(world.prisma, trainerId);
      expect(plan).toMatchObject({ tier: BETA, status: ACTIVE });
      expect(plan.limits.studentCap).toBe(Infinity);
    });

    it('should charge from today when the trainer checks out after BETA_END_DATE', async () => {
      const afterBetaEnd = new Date(BETA_END.getTime() + 2 * DAY_MS);
      vi.setSystemTime(afterBetaEnd);
      await world.prisma.platformSubscription.update({
        where: { trainerId },
        data: { tier: FREE, founderEligibleUntil: new Date(BETA_END.getTime() + 30 * DAY_MS) },
      });

      await checkout({ tier: PRO });

      expect(subscriptionPayload().nextDueDate).toBe('2027-02-17');
    });
  });

  describe('trainer who already has a paid subscription', () => {
    beforeEach(() => {
      seedPlan({
        tier: PRO,
        status: ACTIVE,
        asaasCustomerId: ASAAS_CUSTOMER_ID,
        asaasSubscriptionId: PAID_SUBSCRIPTION_ID,
        checkoutPendingSince: null,
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        cpfCnpj: VALID_CPF,
        currentPeriodEnd: new Date(NOW.getTime() + 20 * DAY_MS),
      });
    });

    it('should answer 409 checkoutAlreadyActive', async () => {
      await expect(checkout({ tier: PLATINUM })).rejects.toMatchObject(
        planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE),
      );
    });

    it('should not create a second Asaas subscription', async () => {
      await checkout({ tier: PLATINUM }).catch(() => {});

      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
      expect(storedSubscription().asaasSubscriptionId).toBe(PAID_SUBSCRIPTION_ID);
    });
  });
});

describe('createCheckout with platform billing off', () => {
  let world;
  let trainerId;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    world = createBillingWorld();
    ({ trainerId } = seedTrainer(world, { subscription: { tier: FREE } }));
    setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });
    asaasClient.createCustomer.mockResolvedValue({ id: ASAAS_CUSTOMER_ID });
    asaasClient.createSubscription.mockResolvedValue({ id: NEW_SUBSCRIPTION_ID, invoiceUrl: FIRST_PAYMENT_URL });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  it('should accept the current body without cpfCnpj or billingCycle', async () => {
    const result = await createCheckout(world.prisma, ASAAS_CONFIG, vi.fn(), { trainerId, tier: PRO, billingType: PIX });

    expect(result).toMatchObject({ checkoutUrl: FIRST_PAYMENT_URL, dueDate: TODAY, subscriptionId: NEW_SUBSCRIPTION_ID });
  });

  it('should create a MONTHLY subscription at the list price starting today', async () => {
    await createCheckout(world.prisma, ASAAS_CONFIG, vi.fn(), { trainerId, tier: PRO, billingType: PIX });

    expect(asaasClient.createSubscription.mock.calls[0][2]).toMatchObject({
      cycle: MONTHLY,
      value: LIST_PRICES.PRO.monthly,
      nextDueDate: TODAY,
    });
  });
});
