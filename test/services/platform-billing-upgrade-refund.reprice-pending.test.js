import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import * as refundService from '../../src/services/platform-refund-service.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import {
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  ASAAS_WEBHOOK_EVENTS,
  PLATFORM_PLAN_TIERS,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  FOUNDER_PRICES,
  LIST_PRICES,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  ASAAS_SUBSCRIPTION_ID,
  REFUNDED_AT,
  UPGRADE_PAYMENT_ID,
  rowAfterPaidUpgrade,
  seedPeriodAndUpgradeCharges,
  subscriptionReference,
  upgradeChargeOf,
} from '../helpers/platform-billing-upgrade-refund-world.js';

const { PRO, PLATINUM, DIAMOND } = PLATFORM_PLAN_TIERS;
const { YEARLY } = ASAAS_CYCLES;
const { REFUNDED } = ASAAS_PAYMENT_STATUSES;
const { PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED } = ASAAS_WEBHOOK_EVENTS;
const REVOKING_EVENTS = [PAYMENT_REFUNDED, PAYMENT_CHARGEBACK_REQUESTED];

describe('undoing a refunded upgrade also reprices the renewals Asaas already generated at the upgraded price', () => {
  let world;
  let trainerId;
  let logger;
  let httpClient;

  const seedUpgradedPlan = (overrides = {}) => {
    ({ trainerId } = seedTrainer(world, { subscription: rowAfterPaidUpgrade(overrides) }));
    seedPeriodAndUpgradeCharges(world, trainerId);
  };

  const asaas = () => ({ config: ASAAS_CONFIG, httpClient });

  const subscriptionUpdates = () => asaasClient.updateSubscription.mock.calls;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(REFUNDED_AT);
    world = createBillingWorld();
    logger = createLogger();
    httpClient = vi.fn();
    asaasClient.updateSubscription.mockResolvedValue({ id: ASAAS_SUBSCRIPTION_ID });
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    enableBilling();
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.useRealTimers();
  });

  describe.each(REVOKING_EVENTS)('%s of the upgrade charge, through the webhook', (event) => {
    it('should update the Asaas subscription once with the previous price, its reference and the pending charges included', async () => {
      seedUpgradedPlan();

      await handleWebhookEvent(world.prisma, { event, payment: upgradeChargeOf(trainerId, { status: REFUNDED }) }, logger, asaas());

      expect(subscriptionUpdates()).toEqual([
        [
          httpClient,
          ASAAS_CONFIG,
          ASAAS_SUBSCRIPTION_ID,
          { value: LIST_PRICES.PRO.monthly, externalReference: subscriptionReference(PRO, trainerId), updatePendingPayments: true },
        ],
      ]);
    });
  });

  describe('undoRefundedUpgrade called directly', () => {
    it('should send updatePendingPayments true to Asaas', async () => {
      seedUpgradedPlan();

      await refundService.undoRefundedUpgrade(world.prisma, { id: UPGRADE_PAYMENT_ID }, logger, asaas());

      expect(asaasClient.updateSubscription).toHaveBeenCalledTimes(1);
      expect(subscriptionUpdates()[0][3]).toMatchObject({ updatePendingPayments: true });
    });

    it('should carry the founder yearly price and the reference of the previous tier with the pending charges included', async () => {
      seedUpgradedPlan({ from: PLATINUM, to: DIAMOND, billingCycle: YEARLY, founderPricing: true });

      await refundService.undoRefundedUpgrade(world.prisma, { id: UPGRADE_PAYMENT_ID }, logger, asaas());

      expect(subscriptionUpdates()[0]).toEqual([
        httpClient,
        ASAAS_CONFIG,
        ASAAS_SUBSCRIPTION_ID,
        {
          value: FOUNDER_PRICES.PLATINUM.yearly,
          externalReference: subscriptionReference(PLATINUM, trainerId),
          updatePendingPayments: true,
        },
      ]);
    });
  });
});
