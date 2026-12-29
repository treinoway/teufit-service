import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';

// Holds the in-memory billing world the mocked src/db.js serves, so the tests can seed and read it.
const hoisted = vi.hoisted(() => ({ world: null }));

vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});

import { setupApp } from '../helpers/setup-app.js';
import { Roles } from '../../src/constants/roles.js';
import { UserStatus } from '../../src/constants/user-status.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { BETA_END_DATE, DAY_MS, activeStudentIds, enableBilling, restoreBillingConfig, seedStudent, seedTrainer } from '../helpers/platform-billing-fixtures.js';
import {
  PENDING_IF_INCOMPLETE,
  PRORATION,
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, PAST_DUE } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const NEXT_PERIOD_END = new Date(PERIOD_END.getTime() + 31 * DAY_MS);
const CHECKOUT_URL = '/trainer/platform-plan/checkout';
const CHANGE_URL = '/trainer/platform-plan/change';
const CANCEL_URL = '/trainer/platform-plan/cancel';
const UPGRADE_INVOICE_ID = 'in_guard_upgrade';
const RENEWAL_INVOICE_ID = 'in_guard_renewal';
const LEGACY_ASAAS_SUBSCRIPTION_ID = 'sub_legacy_asaas';
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000, subscription_items: [] });
const PRORATION_CENTS = 2000;
const STARTER_STUDENTS = 12;
const ALREADY_ON_TIER = { error: 'ALREADY_ON_TIER', messageCode: 'platformPlan.alreadyOnTier' };
const NOT_FOUND = { error: 'SUBSCRIPTION_NOT_FOUND' };
const NO_PAID_SUBSCRIPTION = { error: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.code, messageCode: PLATFORM_PLAN_ERRORS.NO_PAID_SUBSCRIPTION.messageCode };
const CHANGE_NOT_ALLOWED = { error: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code, messageCode: PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.messageCode };
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'aiMessageEvent', 'stripeWebhookEvent'];

describe('platform-plan-route guards and student rules of checkout, change and cancel on Stripe', () => {
  let app;
  let stripe;
  let world;

  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (url, userId, payload) =>
    app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
  const changeTo = (userId, tier) => call(CHANGE_URL, userId, { tier });
  const postEvent = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const seedPaid = (spec = {}) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
  const noStripeWrite = () => {
    expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  };
  const upgradeInvoice = (paid, { tier, status }) =>
    stripeInvoice({
      id: UPGRADE_INVOICE_ID,
      subscription: paid.stripeSubscriptionId,
      customer: paid.customerId,
      tier,
      amount: PRORATION_CENTS,
      status,
      billingReason: STRIPE_BILLING_REASONS.UPDATE,
      paymentIntent: status === 'paid' ? 'pi_guard_upgrade' : null,
      periodStart: NOW,
      periodEnd: PERIOD_END,
      paidAt: status === 'paid' ? NOW : null,
    });
  const answerUpgrade = (paid, { from, to, needsAction }) => {
    stripe.state.invoices.set(UPGRADE_INVOICE_ID, upgradeInvoice(paid, { tier: to, status: needsAction ? 'open' : 'paid' }));
    const subscription = {
      ...stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: needsAction ? from : to, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
      pending_update: needsAction ? PENDING_UPDATE : null,
      latest_invoice: UPGRADE_INVOICE_ID,
    };
    stripe.state.subscriptions.set(paid.stripeSubscriptionId, subscription);
    stripe.subscriptions.update.mockResolvedValueOnce(structuredClone(subscription));
  };
  const seedStudents = (trainerId, count, active) => {
    for (let index = 0; index < count; index += 1) {
      seedStudent(world, trainerId, `student-${String(index).padStart(2, '0')}`, {
        lastWorkoutAt: new Date(NOW.getTime() - index * DAY_MS),
        activeOnPlan: index < active,
      });
    }
  };

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
    await app.ready();
    world = hoisted.world;
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    for (const model of MODELS) await world.prisma[model].deleteMany();
    stripe.reset();
    enableBilling({ betaEndDate: BETA_END_DATE });
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreBillingConfig();
  });

  describe('POST /checkout of a tier that cannot be bought', () => {
    it.each([BETA, FREE])('should answer 400 for %s and never reach Stripe', async (tier) => {
      const trainer = seedTrainer(world, { subscription: { tier: FREE, status: ACTIVE } });

      const res = await call(CHECKOUT_URL, trainer.userId, { tier });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ messageCode: expect.any(String), message: expect.any(String) });
      expect(storedRow(trainer.trainerId)).toMatchObject({ tier: FREE, checkoutPendingSince: null });
      expect(stripe.customers.create).not.toHaveBeenCalled();
      noStripeWrite();
    });
  });

  describe('POST /change on a row without a paid Stripe subscription', () => {
    it.each([
      ['a BETA trainer who never checked out', { tier: BETA, status: ACTIVE }],
      ['a FREE row asking for DIAMOND (no free upgrade)', { tier: FREE, status: ACTIVE }],
      ['a checkout that was never paid', { tier: FREE, status: ACTIVE, stripeCustomerId: 'cus_guard', stripeCheckoutSessionId: 'cs_guard', checkoutPendingSince: NOW }],
      ['a BETA row whose bought plan waits in its Stripe trial', { tier: BETA, status: ACTIVE, pendingTier: PRO, stripeSubscriptionId: 'sub_guard_trial', stripeCustomerId: 'cus_guard' }],
      ['a paid tier still billed through Asaas', { tier: PRO, status: ACTIVE, asaasSubscriptionId: LEGACY_ASAAS_SUBSCRIPTION_ID, billingCycle: MONTHLY }],
    ])('should answer 409 noPaidSubscription for %s, keeping the tier and never reaching Stripe', async (_label, subscription) => {
      const trainer = seedTrainer(world, { subscription });

      const res = await changeTo(trainer.userId, DIAMOND);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(NO_PAID_SUBSCRIPTION);
      expect(storedRow(trainer.trainerId).tier).toBe(subscription.tier);
      noStripeWrite();
    });

    it('should answer 404 to a trainer without a subscription row', async () => {
      const trainer = seedTrainer(world, { subscription: null });

      const res = await changeTo(trainer.userId, DIAMOND);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject(NOT_FOUND);
    });

    it('should answer 400 for BETA and keep the paid plan', async () => {
      const paid = seedPaid();

      const res = await changeTo(paid.userId, BETA);

      expect(res.statusCode).toBe(400);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null });
      noStripeWrite();
    });
  });

  describe('POST /change on a paid Stripe subscription that cannot change now', () => {
    it('should answer 409 alreadyOnTier for the current tier when nothing is pending, touching neither Stripe nor the row', async () => {
      const paid = seedPaid();

      const res = await changeTo(paid.userId, PRO);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(ALREADY_ON_TIER);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null });
      noStripeWrite();
    });

    it('should answer 409 changeNotAllowed while the plan is cancelled at the end of the period, charging and scheduling nothing', async () => {
      const paid = seedPaid({ subscription: { cancelAtPeriodEnd: true } });

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(CHANGE_NOT_ALLOWED);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null });
      noStripeWrite();
    });

    it('should answer 409 changeNotAllowed for an upgrade once the paid period is over and the renewal is not paid yet', async () => {
      const paid = seedPaid({ periodStart: new Date(NOW.getTime() - 31 * DAY_MS), periodEnd: new Date(NOW.getTime() - DAY_MS) });

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(CHANGE_NOT_ALLOWED);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, priceAmount: amountOf(PRO) });
      noStripeWrite();
    });

    it('should still upgrade one day before the period ends', async () => {
      const paid = seedPaid({ periodEnd: new Date(NOW.getTime() + DAY_MS) });
      answerUpgrade(paid, { from: PRO, to: DIAMOND, needsAction: false });

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId).tier).toBe(DIAMOND);
    });
  });

  describe('POST /cancel on a row without a paid subscription', () => {
    it('should answer 409 noPaidSubscription to a BETA trainer who never checked out, leaving the row alone', async () => {
      const trainer = seedTrainer(world, { subscription: { tier: BETA, status: ACTIVE } });

      const res = await call(CANCEL_URL, trainer.userId);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject(NO_PAID_SUBSCRIPTION);
      expect(storedRow(trainer.trainerId).tier).toBe(BETA);
      expect(storedRow(trainer.trainerId).cancelAtPeriodEnd).not.toBe(true);
      noStripeWrite();
    });

    it('should answer 404 to a trainer without a subscription row', async () => {
      const trainer = seedTrainer(world, { subscription: null });

      const res = await call(CANCEL_URL, trainer.userId);

      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject(NOT_FOUND);
    });
  });

  describe('STARTER in the tier order', () => {
    it('should treat STARTER → PRO as an upgrade invoiced now', async () => {
      const paid = seedPaid({ tier: STARTER });
      answerUpgrade(paid, { from: STARTER, to: PRO, needsAction: false });

      await changeTo(paid.userId, PRO);

      expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
        items: [expect.objectContaining({ price: priceIdOf(PRO, MONTHLY) })],
        proration_behavior: PRORATION.ALWAYS_INVOICE,
        payment_behavior: PENDING_IF_INCOMPLETE,
      });
    });

    it('should treat PRO → STARTER as a downgrade applied at the next renewal', async () => {
      const paid = seedPaid();

      const res = await changeTo(paid.userId, STARTER);

      expect(res.json()).toMatchObject({ tier: PRO, pendingTier: STARTER });
      expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
        items: [expect.objectContaining({ price: priceIdOf(STARTER, MONTHLY) })],
        proration_behavior: PRORATION.NONE,
      });
    });
  });

  describe('undo of a pending change by asking for the current tier', () => {
    it('should put a founder plan back on its founder price at Stripe', async () => {
      const paid = seedPaid({ tier: DIAMOND, founder: true });
      await changeTo(paid.userId, PRO);
      stripe.subscriptions.update.mockClear();

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.json()).toMatchObject({ tier: DIAMOND, pendingTier: null });
      expect(stripe.subscriptions.update.mock.calls[0][1]).toMatchObject({
        items: [expect.objectContaining({ price: priceIdOf(DIAMOND, MONTHLY, true) })],
        proration_behavior: PRORATION.NONE,
      });
    });

    it('should drop a pending upgrade whose invoice is unpaid by voiding that invoice, without updating the subscription', async () => {
      useIncludablePayments(stripe);
      const paid = seedPaid();
      answerUpgrade(paid, { from: PRO, to: DIAMOND, needsAction: true });
      await changeTo(paid.userId, DIAMOND);
      stripe.subscriptions.update.mockClear();

      const res = await changeTo(paid.userId, PRO);

      expect(res.json()).toMatchObject({ tier: PRO, pendingTier: null });
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
      expect(stripe.invoices.voidInvoice.mock.calls.map(([invoiceId]) => invoiceId)).toEqual([UPGRADE_INVOICE_ID]);
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });
  });

  describe('students on an upgrade', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ tier: STARTER });
      seedStudents(paid.trainerId, STARTER_STUDENTS, 10);
    });

    it('should reactivate the blocked students when the upgrade is paid in the same call', async () => {
      answerUpgrade(paid, { from: STARTER, to: PRO, needsAction: false });

      await changeTo(paid.userId, PRO);

      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(STARTER_STUDENTS);
    });

    it('should keep the blocked students blocked while the upgrade waits for its invoice', async () => {
      answerUpgrade(paid, { from: STARTER, to: PRO, needsAction: true });

      await changeTo(paid.userId, PRO);

      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(10);
    });

    it('should reactivate the blocked students once the invoice.paid of the pending upgrade arrives', async () => {
      answerUpgrade(paid, { from: STARTER, to: PRO, needsAction: true });
      await changeTo(paid.userId, PRO);
      const paidInvoice = upgradeInvoice(paid, { tier: PRO, status: 'paid' });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, paidInvoice);
      stripe.state.subscriptions.set(
        paid.stripeSubscriptionId,
        stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
      );

      await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, paidInvoice));

      expect(storedRow(paid.trainerId).tier).toBe(PRO);
      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(STARTER_STUDENTS);
    });

    it('should neither upgrade nor reactivate anyone for a paid proration invoice no change is waiting for', async () => {
      const stray = upgradeInvoice(paid, { tier: PRO, status: 'paid' });
      stripe.state.invoices.set(UPGRADE_INVOICE_ID, stray);

      await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, stray));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: STARTER, pendingTier: null, priceAmount: amountOf(STARTER) });
      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(10);
    });
  });

  describe('students on a same-tier renewal', () => {
    it('should keep paused the students the trainer chose to pause below the cap', async () => {
      const paid = seedPaid();
      seedStudents(paid.trainerId, 3, 2);
      stripe.state.subscriptions.set(
        paid.stripeSubscriptionId,
        stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: PRO, periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END, trainerId: paid.trainerId }),
      );
      const renewal = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: PRO,
        amount: Math.round(amountOf(PRO) * 100),
        paymentIntent: 'pi_guard_renewal',
        periodStart: PERIOD_END,
        periodEnd: NEXT_PERIOD_END,
        paidAt: PERIOD_END,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, renewal);
      vi.setSystemTime(new Date(PERIOD_END.getTime() + 60 * 1000));

      await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, renewal));

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, status: ACTIVE, currentPeriodEnd: NEXT_PERIOD_END });
      expect(activeStudentIds(world, paid.trainerId)).toEqual(['student-00', 'student-01']);
    });
  });

  describe('POST /change while PAST_DUE', () => {
    it('should charge nothing and keep the tier', async () => {
      const paid = seedPaid({ subscription: { status: PAST_DUE, pastDueSince: NOW } });

      await changeTo(paid.userId, DIAMOND);

      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null });
      noStripeWrite();
    });
  });
});
