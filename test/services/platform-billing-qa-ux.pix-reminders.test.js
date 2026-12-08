import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../src/billing/asaas-client.js', async () =>
  (await import('../helpers/platform-billing-fixtures.js')).createAsaasClientMock(),
);

import * as asaasClient from '../../src/billing/asaas-client.js';
import { runPlatformBillingJob } from '../../src/services/platform-billing-service.js';
import {
  ASAAS_BILLING_TYPES,
  ASAAS_CYCLES,
  ASAAS_PAYMENT_STATUSES,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
} from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import {
  ASAAS_CONFIG,
  BETA_END_DATE,
  DAY_MS,
  LIST_PRICES,
  createBillingEmailHandler,
  createLogger,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
  setBillingConfig,
} from '../helpers/platform-billing-fixtures.js';
import { paidPlanRow } from '../helpers/platform-billing-guarantee-world.js';

const { FREE, PRO, PLATINUM, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { PIX, CREDIT_CARD, BOLETO } = ASAAS_BILLING_TYPES;
const { PENDING, CONFIRMED, REFUNDED, OVERDUE } = ASAAS_PAYMENT_STATUSES;
const AVAILABLE_EMAIL = 'sendPlatformPixChargeAvailableEmail';
const DUE_SOON_EMAIL = 'sendPlatformPixChargeDueSoonEmail';
const PIX_PAYMENT_ID = 'pay_pix_reminder_renewal';
const OTHER_PIX_PAYMENT_ID = 'pay_pix_reminder_other_trainer';
const INVOICE_URL = 'https://sandbox.asaas.com/i/pix_reminder_renewal';
const OTHER_INVOICE_URL = 'https://sandbox.asaas.com/i/pix_reminder_other_trainer';
const OTHER_ASAAS_SUBSCRIPTION_ID = 'sub_pix_reminder_other_trainer';
const CHARGE_AMOUNT = LIST_PRICES.PRO.monthly;

// The renewal of a PRO monthly plan: Asaas generates the Pix charge on 2026-12-26 for the period that starts on 2027-01-05.
const DUE_DAY = '2027-01-05';
const DUE_DATE = new Date(`${DUE_DAY}T00:00:00.000Z`);
const CREATED_AT = new Date('2026-12-26T13:00:00.000Z');
const SAME_DAY_AS_CREATION = new Date('2026-12-26T00:00:00.000Z');
const TICK_AFTER_CREATION = new Date('2026-12-26T15:00:00.000Z');
const NEXT_DAY_TICK = new Date('2026-12-27T15:00:00.000Z');
const TWO_DAYS_BEFORE_DUE = new Date('2027-01-03T15:00:00.000Z');
const DAY_BEFORE_DUE = new Date('2027-01-04T15:00:00.000Z');
const ON_THE_DUE_DAY = new Date('2027-01-05T15:00:00.000Z');
const DAY_AFTER_DUE = new Date('2027-01-06T15:00:00.000Z');
const LATE_EVENING_TWO_DAYS_BEFORE_IN_SAO_PAULO = new Date('2027-01-04T02:00:00.000Z');
const JUST_AFTER_MIDNIGHT_DAY_BEFORE_IN_SAO_PAULO = new Date('2027-01-04T03:30:00.000Z');
const LATE_EVENING_CREATION_IN_SAO_PAULO = new Date('2026-12-27T01:00:00.000Z');
const NEXT_SAO_PAULO_DAY = new Date('2026-12-27T00:00:00.000Z');
const TICK_RIGHT_AFTER_LATE_CREATION = new Date('2026-12-27T01:30:00.000Z');
const TRIAL_ENDS_IN_THREE_DAYS = new Date(TICK_AFTER_CREATION.getTime() + 3 * DAY_MS);

// A charge generated far ahead of its due day: the charge-available email waits until the due day is at most 10 São Paulo days away.
const FAR_DUE_DATE = new Date('2027-02-24T00:00:00.000Z');
const ELEVEN_DAYS_BEFORE_FAR_DUE = new Date('2027-02-13T15:00:00.000Z');
const TEN_DAYS_BEFORE_FAR_DUE = new Date('2027-02-14T15:00:00.000Z');
const NINE_DAYS_BEFORE_FAR_DUE = new Date('2027-02-15T15:00:00.000Z');
const LATE_EVENING_ELEVEN_DAYS_BEFORE_FAR_DUE_IN_SAO_PAULO = new Date('2027-02-14T02:00:00.000Z');
const BETA_DEFERRED_FIRST_DUE_DATE = new Date('2027-03-30T00:00:00.000Z');

// Columns of the stored Pix renewal charge of a subscription, PENDING until paid.
function pixChargeRow(subscriptionId, overrides = {}) {
  return {
    subscriptionId,
    asaasPaymentId: PIX_PAYMENT_ID,
    amount: CHARGE_AMOUNT,
    status: PENDING,
    dueDate: DUE_DATE,
    paidAt: null,
    billingType: PIX,
    invoiceUrl: INVOICE_URL,
    tier: PRO,
    billingCycle: ASAAS_CYCLES.MONTHLY,
    isUpgrade: false,
    createdAt: CREATED_AT,
    ...overrides,
  };
}

// Builds the injected email client of the billing job with spies for the two Pix reminders.
function createEmailHandlerWithPixReminders() {
  return {
    ...createBillingEmailHandler(),
    [AVAILABLE_EMAIL]: vi.fn().mockResolvedValue({ id: 'email-pix-available' }),
    [DUE_SOON_EMAIL]: vi.fn().mockResolvedValue({ id: 'email-pix-due-soon' }),
  };
}

const CHARGES_THAT_GET_NO_REMINDER = [
  { label: 'a credit card charge', plan: {}, charge: { billingType: CREDIT_CARD } },
  { label: 'a boleto charge', plan: {}, charge: { billingType: BOLETO } },
  { label: 'a charge already paid', plan: {}, charge: { status: CONFIRMED, paidAt: CREATED_AT } },
  { label: 'a refunded charge', plan: {}, charge: { status: REFUNDED, paidAt: CREATED_AT } },
  { label: 'an overdue charge', plan: {}, charge: { status: OVERDUE } },
  { label: 'the charge of an upgrade', plan: {}, charge: { tier: PLATINUM, billingCycle: null, isUpgrade: true } },
  { label: 'a plan cancelled at the end of the period', plan: { cancelAtPeriodEnd: true }, charge: {} },
  { label: 'a FREE row', plan: { tier: FREE, asaasSubscriptionId: null, billingCycle: null, priceAmount: null }, charge: {} },
  { label: 'a plan that no longer holds an Asaas subscription', plan: { asaasSubscriptionId: null }, charge: {} },
];

describe('runPlatformBillingJob in platform-billing-service: Pix reminder emails', () => {
  let world;
  let emailHandler;
  let logger;
  let trainer;

  const seedPlanWithCharge = ({ key = 'a', plan = {}, charge = {} } = {}) => {
    const seeded = seedTrainer(world, { key, subscription: paidPlanRow(plan) });
    const subscriptionId = world.row('platformSubscription', { trainerId: seeded.trainerId }).id;
    world.insert('platformSubscriptionPayment', pixChargeRow(subscriptionId, charge));
    return seeded;
  };

  const runJobAt = (now) => {
    vi.setSystemTime(now);
    return runPlatformBillingJob(world.prisma, { now, asaasConfig: ASAAS_CONFIG, httpClient: vi.fn(), emailHandler, logger });
  };

  const runJobsAt = async (...moments) => {
    for (const now of moments) await runJobAt(now);
  };

  const expectedPayload = (recipient = trainer, invoiceUrl = INVOICE_URL) =>
    expect.objectContaining({ to: recipient.email, amount: CHARGE_AMOUNT, dueDate: DUE_DAY, invoiceUrl });

  const notificationReferences = () => world.rows('platformBillingNotification', { trainerId: trainer.trainerId }).map((row) => row.reference);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(TICK_AFTER_CREATION);
    world = createBillingWorld();
    emailHandler = createEmailHandlerWithPixReminders();
    logger = createLogger();
    asaasClient.deleteSubscription.mockResolvedValue({ deleted: true });
    asaasClient.deletePayment.mockResolvedValue({ deleted: true });
    asaasClient.listSubscriptionPayments.mockResolvedValue({ data: [] });
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    restoreBillingConfig();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  describe('the charge-available email', () => {
    it('should email the trainer the amount, the due day and the invoice link of a new Pix renewal', async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(TICK_AFTER_CREATION);

      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledOnce();
      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledWith(expectedPayload());
    });

    it("should greet the trainer by the user's first name", async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(TICK_AFTER_CREATION);

      expect(Object.values(emailHandler[AVAILABLE_EMAIL].mock.calls[0][0])).toContain('Trainer a');
    });

    it('should send it only once over the next ticks', async () => {
      trainer = seedPlanWithCharge();

      await runJobsAt(TICK_AFTER_CREATION, TICK_AFTER_CREATION, NEXT_DAY_TICK, TWO_DAYS_BEFORE_DUE);

      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledOnce();
    });

    it('should record the claim of the email under the Asaas payment id', async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(TICK_AFTER_CREATION);

      expect(notificationReferences().some((reference) => reference.includes(PIX_PAYMENT_ID))).toBe(true);
    });

    it('should not send it for the first charge of a checkout, due the São Paulo day it was created', async () => {
      trainer = seedPlanWithCharge({ charge: { dueDate: SAME_DAY_AS_CREATION } });

      await runJobsAt(TICK_AFTER_CREATION, NEXT_DAY_TICK);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
    });

    it('should send it for a charge created late in the São Paulo evening and due the next São Paulo day', async () => {
      vi.stubEnv('TZ', 'UTC');
      trainer = seedPlanWithCharge({ charge: { createdAt: LATE_EVENING_CREATION_IN_SAO_PAULO, dueDate: NEXT_SAO_PAULO_DAY } });

      await runJobAt(TICK_RIGHT_AFTER_LATE_CREATION);

      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledOnce();
    });

    it('should email each trainer about their own charge only', async () => {
      trainer = seedPlanWithCharge();
      const other = seedPlanWithCharge({
        key: 'b',
        plan: { asaasSubscriptionId: OTHER_ASAAS_SUBSCRIPTION_ID },
        charge: { asaasPaymentId: OTHER_PIX_PAYMENT_ID, invoiceUrl: OTHER_INVOICE_URL },
      });

      await runJobAt(TICK_AFTER_CREATION);

      const sent = emailHandler[AVAILABLE_EMAIL].mock.calls.map(([args]) => [args.to, args.invoiceUrl]).sort();
      expect(sent).toEqual([
        [trainer.email, INVOICE_URL],
        [other.email, OTHER_INVOICE_URL],
      ]);
    });
  });

  describe('the charge-available email of a charge due more than 10 days ahead', () => {
    it('should not send it right after the charge is created 60 days before its due day', async () => {
      trainer = seedPlanWithCharge({ charge: { dueDate: FAR_DUE_DATE } });

      await runJobAt(TICK_AFTER_CREATION);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
    });

    it('should not send it 11 São Paulo days before the due day', async () => {
      trainer = seedPlanWithCharge({ charge: { dueDate: FAR_DUE_DATE } });

      await runJobsAt(TICK_AFTER_CREATION, ELEVEN_DAYS_BEFORE_FAR_DUE);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
    });

    it('should send it once on the first tick 10 São Paulo days before the due day', async () => {
      trainer = seedPlanWithCharge({ charge: { dueDate: FAR_DUE_DATE } });

      await runJobsAt(TICK_AFTER_CREATION, ELEVEN_DAYS_BEFORE_FAR_DUE, TEN_DAYS_BEFORE_FAR_DUE, TEN_DAYS_BEFORE_FAR_DUE, NINE_DAYS_BEFORE_FAR_DUE);

      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledOnce();
      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledWith(
        expect.objectContaining({ to: trainer.email, amount: CHARGE_AMOUNT, dueDate: '2027-02-24', invoiceUrl: INVOICE_URL }),
      );
    });

    it('should count the days by the São Paulo day, whatever the time zone of the server', async () => {
      vi.stubEnv('TZ', 'UTC');
      trainer = seedPlanWithCharge({ charge: { dueDate: FAR_DUE_DATE } });

      await runJobAt(LATE_EVENING_ELEVEN_DAYS_BEFORE_FAR_DUE_IN_SAO_PAULO);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
    });

    it('should not send it in December for the deferred first charge of a BETA checkout due on 2027-03-30', async () => {
      trainer = seedPlanWithCharge({
        plan: { tier: BETA, checkoutPendingSince: CREATED_AT, founderPricing: true },
        charge: { dueDate: BETA_DEFERRED_FIRST_DUE_DATE },
      });

      await runJobsAt(TICK_AFTER_CREATION, NEXT_DAY_TICK);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
    });
  });

  describe('the due-soon email', () => {
    it('should not send it two days before the due day', async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(TWO_DAYS_BEFORE_DUE);

      expect(emailHandler[DUE_SOON_EMAIL]).not.toHaveBeenCalled();
    });

    it('should email the trainer the amount, the due day and the invoice link the day before the due day', async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(DAY_BEFORE_DUE);

      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledOnce();
      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledWith(expectedPayload());
    });

    it('should not send it again on the due day once it was sent the day before', async () => {
      trainer = seedPlanWithCharge();

      await runJobsAt(DAY_BEFORE_DUE, DAY_BEFORE_DUE, ON_THE_DUE_DAY);

      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledOnce();
    });

    it('should catch up on the due day when no tick ran the day before', async () => {
      trainer = seedPlanWithCharge();

      await runJobsAt(TWO_DAYS_BEFORE_DUE, ON_THE_DUE_DAY);

      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledOnce();
      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledWith(expectedPayload());
    });

    it('should not send it once the due day has passed', async () => {
      trainer = seedPlanWithCharge();

      await runJobAt(DAY_AFTER_DUE);

      expect(emailHandler[DUE_SOON_EMAIL]).not.toHaveBeenCalled();
    });

    it('should wait for the day before the due day to start in São Paulo, whatever the time zone of the server', async () => {
      vi.stubEnv('TZ', 'UTC');
      trainer = seedPlanWithCharge();

      await runJobAt(LATE_EVENING_TWO_DAYS_BEFORE_IN_SAO_PAULO);
      expect(emailHandler[DUE_SOON_EMAIL]).not.toHaveBeenCalled();

      await runJobAt(JUST_AFTER_MIDNIGHT_DAY_BEFORE_IN_SAO_PAULO);
      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledOnce();
    });

    it('should record its claim under the Asaas payment id, apart from the charge-available one', async () => {
      trainer = seedPlanWithCharge();

      await runJobsAt(TICK_AFTER_CREATION, DAY_BEFORE_DUE);

      const references = notificationReferences().filter((reference) => reference.includes(PIX_PAYMENT_ID));
      expect(references).toHaveLength(2);
    });
  });

  describe('charges that get no reminder', () => {
    it.each(CHARGES_THAT_GET_NO_REMINDER)('should send neither email for $label', async ({ plan, charge }) => {
      trainer = seedPlanWithCharge({ plan, charge });

      await runJobsAt(TICK_AFTER_CREATION, DAY_BEFORE_DUE, ON_THE_DUE_DAY);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
      expect(emailHandler[DUE_SOON_EMAIL]).not.toHaveBeenCalled();
    });

    it('should send neither email while platform billing is off', async () => {
      trainer = seedPlanWithCharge();
      setBillingConfig({ enabled: false, betaEndDate: BETA_END_DATE });

      await runJobsAt(TICK_AFTER_CREATION, DAY_BEFORE_DUE);

      expect(emailHandler[AVAILABLE_EMAIL]).not.toHaveBeenCalled();
      expect(emailHandler[DUE_SOON_EMAIL]).not.toHaveBeenCalled();
    });
  });

  describe('a failed send', () => {
    it('should not make the job fail', async () => {
      trainer = seedPlanWithCharge();
      emailHandler[AVAILABLE_EMAIL].mockRejectedValueOnce(new Error('email provider down'));

      await expect(runJobAt(TICK_AFTER_CREATION)).resolves.toEqual(expect.any(Object));
    });

    it('should retry the charge-available email on the next tick, and only until it is sent', async () => {
      trainer = seedPlanWithCharge();
      emailHandler[AVAILABLE_EMAIL].mockRejectedValueOnce(new Error('email provider down'));

      await runJobsAt(TICK_AFTER_CREATION, NEXT_DAY_TICK, TWO_DAYS_BEFORE_DUE);

      expect(emailHandler[AVAILABLE_EMAIL]).toHaveBeenCalledTimes(2);
    });

    it('should retry the due-soon email on the next tick of the due window', async () => {
      trainer = seedPlanWithCharge();
      emailHandler[DUE_SOON_EMAIL].mockRejectedValueOnce(new Error('email provider down'));

      await runJobsAt(DAY_BEFORE_DUE, ON_THE_DUE_DAY, ON_THE_DUE_DAY);

      expect(emailHandler[DUE_SOON_EMAIL]).toHaveBeenCalledTimes(2);
    });

    it("should not keep the other trainers' reminders from being sent in the same tick", async () => {
      trainer = seedPlanWithCharge();
      const other = seedPlanWithCharge({
        key: 'b',
        plan: { asaasSubscriptionId: OTHER_ASAAS_SUBSCRIPTION_ID },
        charge: { asaasPaymentId: OTHER_PIX_PAYMENT_ID, invoiceUrl: OTHER_INVOICE_URL },
      });
      emailHandler[AVAILABLE_EMAIL].mockRejectedValueOnce(new Error('email provider down'));

      await runJobAt(TICK_AFTER_CREATION);

      const recipients = emailHandler[AVAILABLE_EMAIL].mock.calls.map(([args]) => args.to).sort();
      expect(recipients).toEqual([trainer.email, other.email].sort());
    });

    it('should not keep the other billing emails of the tick from being sent', async () => {
      trainer = seedPlanWithCharge();
      seedTrainer(world, {
        key: 'trialing',
        subscription: { tier: DIAMOND, status: PLATFORM_SUBSCRIPTION_STATUSES.TRIALING, trialEndsAt: TRIAL_ENDS_IN_THREE_DAYS },
      });
      emailHandler[AVAILABLE_EMAIL].mockRejectedValue(new Error('email provider down'));

      await runJobAt(TICK_AFTER_CREATION);

      expect(emailHandler.sendPlatformTrialEndingEmail).toHaveBeenCalledOnce();
    });
  });
});
