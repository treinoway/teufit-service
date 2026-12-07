import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);
vi.mock('../../src/services/email-verified-guard.js', () => ({
  assertEmailVerified: vi.fn(),
  isUserEmailVerified: vi.fn(),
}));

import * as asaasClient from '../../src/billing/asaas-client.js';
import { createCheckout } from '../../src/services/asaas-subscription-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  PLATFORM_PLAN_ERRORS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { ASAAS_CONFIG, BETA_END_DATE, enableBilling, restoreBillingConfig, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  EARLY_ASAAS_SUBSCRIPTION_ID,
  PAID_EARLY_AT,
  betaRowPaidEarly,
} from '../helpers/platform-billing-early-paid-beta.js';

const { PRO, PLATINUM, BETA } = PLATFORM_PLAN_TIERS;
const REPLACEMENT_SUBSCRIPTION_ID = 'sub_early_beta_replacement';
const CHECKOUT_ALREADY_ACTIVE = Object.freeze({
  httpStatus: PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE.status,
  error: PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE.code,
  messageCode: PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE.messageCode,
});

describe('createCheckout for a BETA row whose first charge was already paid early', () => {
  let world;
  let trainerId;
  let httpClient;

  const storedSubscription = () => world.row('platformSubscription', { trainerId });

  const checkOut = (tier) =>
    createCheckout(world.prisma, ASAAS_CONFIG, httpClient, {
      trainerId,
      tier,
      billingType: ASAAS_BILLING_TYPES.PIX,
      billingCycle: ASAAS_CYCLES.MONTHLY,
    });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(PAID_EARLY_AT);
    world = createBillingWorld();
    httpClient = vi.fn();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.updateCustomer.mockResolvedValue({});
    asaasClient.createSubscription.mockResolvedValue({ id: REPLACEMENT_SUBSCRIPTION_ID });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
    enableBilling({ betaEndDate: BETA_END_DATE });
    ({ trainerId } = seedTrainer(world, { subscription: betaRowPaidEarly() }));
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each([PRO, PLATINUM])('checking out %s again', (tier) => {
    it('should answer 409 platformPlan.checkoutAlreadyActive', async () => {
      await expect(checkOut(tier)).rejects.toMatchObject(CHECKOUT_ALREADY_ACTIVE);
    });

    it('should not delete the paid subscription at Asaas nor create another one', async () => {
      await checkOut(tier).catch(() => {});

      expect(asaasClient.deleteSubscription).not.toHaveBeenCalled();
      expect(asaasClient.createSubscription).not.toHaveBeenCalled();
    });

    it('should leave the row on BETA with its paid subscription and pending tier', async () => {
      const before = storedSubscription();

      await checkOut(tier).catch(() => {});

      expect(storedSubscription()).toEqual(before);
      expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO, asaasSubscriptionId: EARLY_ASAAS_SUBSCRIPTION_ID });
    });
  });
});
