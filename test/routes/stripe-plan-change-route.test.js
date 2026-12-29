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
import { ASAAS_CYCLES, PLAN_LIMITS, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES, TIER_CHANGE_KINDS } from '../../src/constants/platform-plan.js';
import { formatDateOnly } from '../../src/helpers/date-helpers.js';
import { BETA_END_DATE, DAY_MS, activeStudentIds, enableBilling, restoreBillingConfig, seedStudent } from '../helpers/platform-billing-fixtures.js';
import {
  PENDING_IF_INCOMPLETE,
  PRORATION,
  STRIPE_BILLING_REASONS,
  STRIPE_EVENT_TYPES,
  STRIPE_WEBHOOK_URL,
  amountOf,
  createStripeFake,
  hostedInvoiceUrlOf,
  priceIdOf,
  restoreStripeConfig,
  seedStripePaidTrainer,
  signedWebhook,
  stripeApiError,
  stripeEvent,
  stripeInvoice,
  stripeSubscription,
  subscriptionItemIdOf,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { STARTER, PRO, DIAMOND } = PLATFORM_PLAN_TIERS;
const { MONTHLY } = ASAAS_CYCLES;
const NOW = new Date('2026-12-20T15:00:00.000Z');
const TODAY_SAO_PAULO = '2026-12-20';
const PERIOD_START = new Date(NOW.getTime() - 10 * DAY_MS);
const PERIOD_END = new Date(NOW.getTime() + 20 * DAY_MS);
const FOUNDER_WINDOW_END = new Date(NOW.getTime() + 5 * DAY_MS);
const NEXT_PERIOD_END = new Date(PERIOD_END.getTime() + 31 * DAY_MS);
const CHANGE_URL = '/trainer/platform-plan/change';
const PREVIEW_URL = '/trainer/platform-plan/change/preview';
const UPGRADE_INVOICE_ID = 'in_upgrade_a';
const UPGRADE_PAYMENT_INTENT_ID = 'pi_upgrade_a';
const RENEWAL_INVOICE_ID = 'in_renewal_a';
const PRORATION_CENTS = 4667;
const PRORATION_AMOUNT = 46.67;
const STUDENT_COUNT = 12;
const PENDING_UPDATE = Object.freeze({ expires_at: 1797600000, subscription_items: [] });
const MODELS = ['user', 'trainer', 'platformSubscription', 'platformSubscriptionPayment', 'trainerStudent', 'aiUsageEvent', 'aiMessageEvent', 'stripeWebhookEvent'];

describe('POST /trainer/platform-plan/change and its preview on Stripe', () => {
  let app;
  let stripe;
  let world;

  const tokenFor = (userId) => app.jwt.sign({ sub: userId, email: `${userId}@example.com`, roles: [Roles.TRAINER], status: UserStatus.ACTIVE });
  const call = (method, url, userId, payload) =>
    app.inject({ method, url, headers: { authorization: `Bearer ${tokenFor(userId)}` }, ...(payload === undefined ? {} : { payload }) });
  const changeTo = (userId, tier) => call('POST', CHANGE_URL, userId, { tier });
  const preview = (userId, tier) => call('GET', `${PREVIEW_URL}?tier=${tier}`, userId);
  const postEvent = (event) => {
    const { payload, headers } = signedWebhook(event);
    return app.inject({ method: 'POST', url: STRIPE_WEBHOOK_URL, headers, payload });
  };
  const storedRow = (trainerId) => world.row('platformSubscription', { trainerId });
  const updateCall = () => stripe.subscriptions.update.mock.calls[0] ?? [];
  const seedPaid = (spec = {}) => seedStripePaidTrainer(world, stripe, { tier: PRO, periodStart: PERIOD_START, periodEnd: PERIOD_END, ...spec });
  const upgradeInvoice = (paid, status) =>
    stripeInvoice({
      id: UPGRADE_INVOICE_ID,
      subscription: paid.stripeSubscriptionId,
      customer: paid.customerId,
      tier: DIAMOND,
      amount: PRORATION_CENTS,
      status,
      billingReason: STRIPE_BILLING_REASONS.UPDATE,
      paymentIntent: status === 'paid' ? UPGRADE_PAYMENT_INTENT_ID : null,
      periodStart: NOW,
      periodEnd: PERIOD_END,
      paidAt: status === 'paid' ? NOW : null,
    });
  const answerUpgrade = (paid, { needsAction }) => {
    const invoice = upgradeInvoice(paid, needsAction ? 'open' : 'paid');
    stripe.state.invoices.set(UPGRADE_INVOICE_ID, invoice);
    const tierAfter = needsAction ? PRO : DIAMOND;
    const subscription = {
      ...stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: tierAfter, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
      pending_update: needsAction ? PENDING_UPDATE : null,
      latest_invoice: UPGRADE_INVOICE_ID,
    };
    stripe.state.subscriptions.set(paid.stripeSubscriptionId, subscription);
    stripe.subscriptions.update.mockResolvedValueOnce(structuredClone(subscription));
    return invoice;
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

  describe('upgrade PRO → DIAMOND (criterion 7)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid();
    });

    it('should switch the subscription item to the DIAMOND price, invoicing the proration now and only if it is paid', async () => {
      answerUpgrade(paid, { needsAction: false });

      await changeTo(paid.userId, DIAMOND);
      const [subscriptionId, params] = updateCall();

      expect(subscriptionId).toBe(paid.stripeSubscriptionId);
      expect(params).toEqual(
        expect.objectContaining({
          items: [expect.objectContaining({ id: subscriptionItemIdOf(paid.stripeSubscriptionId), price: priceIdOf(DIAMOND, MONTHLY) })],
          proration_behavior: PRORATION.ALWAYS_INVOICE,
          payment_behavior: PENDING_IF_INCOMPLETE,
        }),
      );
    });

    describe('when the proration invoice is paid in the same call (no pending_update)', () => {
      const appliedState = (row) => ({
        tier: row.tier,
        pendingTier: row.pendingTier,
        stripePendingInvoiceId: row.stripePendingInvoiceId,
        priceAmount: row.priceAmount,
        upgradedFromTier: row.upgradedFromTier,
        upgradedFromPrice: row.upgradedFromPrice,
        upgradePaymentIds: row.upgradePaymentIds,
      });

      it('should answer DIAMOND at once with nothing pending and no checkoutUrl', async () => {
        answerUpgrade(paid, { needsAction: false });

        const res = await changeTo(paid.userId, DIAMOND);

        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ tier: DIAMOND, pendingTier: null, checkoutUrl: null, qrCode: null, pixCopyPaste: null });
      });

      it('should store DIAMOND with its price and the undo data of the upgrade', async () => {
        answerUpgrade(paid, { needsAction: false });

        await changeTo(paid.userId, DIAMOND);

        expect(storedRow(paid.trainerId)).toMatchObject({
          tier: DIAMOND,
          pendingTier: null,
          stripePendingInvoiceId: null,
          priceAmount: amountOf(DIAMOND, MONTHLY),
          upgradedFromTier: PRO,
          upgradedFromPrice: amountOf(PRO, MONTHLY),
          upgradePaymentIds: [UPGRADE_INVOICE_ID],
        });
      });

      it('should change nothing on the plan when the invoice.paid and subscription.updated webhooks follow', async () => {
        const invoice = answerUpgrade(paid, { needsAction: false });
        await changeTo(paid.userId, DIAMOND);
        const applied = appliedState(storedRow(paid.trainerId));

        const responses = [
          await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice)),
          await postEvent(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, stripe.state.subscriptions.get(paid.stripeSubscriptionId))),
        ];

        expect(responses.map((res) => res.statusCode)).toEqual([200, 200]);
        expect(appliedState(storedRow(paid.trainerId))).toEqual(applied);
      });

      it('should end with one upgrade payment for the proration invoice', async () => {
        const invoice = answerUpgrade(paid, { needsAction: false });
        await changeTo(paid.userId, DIAMOND);

        await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, invoice));

        const payments = world.rows('platformSubscriptionPayment', { stripeInvoiceId: UPGRADE_INVOICE_ID });
        expect(payments).toHaveLength(1);
        expect(payments[0]).toMatchObject({ isUpgrade: true, tier: DIAMOND, stripePaymentIntentId: UPGRADE_PAYMENT_INTENT_ID });
        expect(Number(payments[0].amount)).toBe(PRORATION_AMOUNT);
      });
    });

    describe('when the card needs authentication (pending_update)', () => {
      it('should keep the tier PRO with DIAMOND pending and answer the hosted invoice URL as checkoutUrl', async () => {
        answerUpgrade(paid, { needsAction: true });

        const res = await changeTo(paid.userId, DIAMOND);

        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ tier: PRO, pendingTier: DIAMOND, checkoutUrl: hostedInvoiceUrlOf(UPGRADE_INVOICE_ID) });
        expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID });
      });

      it('should apply DIAMOND with the undo data once the invoice.paid webhook arrives', async () => {
        answerUpgrade(paid, { needsAction: true });
        await changeTo(paid.userId, DIAMOND);
        const paidInvoice = upgradeInvoice(paid, 'paid');
        stripe.state.invoices.set(UPGRADE_INVOICE_ID, paidInvoice);
        stripe.state.subscriptions.set(
          paid.stripeSubscriptionId,
          stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: DIAMOND, periodStart: PERIOD_START, periodEnd: PERIOD_END, trainerId: paid.trainerId }),
        );

        const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, paidInvoice));

        expect(res.statusCode).toBe(200);
        expect(storedRow(paid.trainerId)).toMatchObject({
          tier: DIAMOND,
          pendingTier: null,
          stripePendingInvoiceId: null,
          priceAmount: amountOf(DIAMOND, MONTHLY),
          upgradedFromTier: PRO,
          upgradedFromPrice: amountOf(PRO, MONTHLY),
          upgradePaymentIds: [UPGRADE_INVOICE_ID],
        });
      });
    });

    it('should keep PRO and free the plan from the pending upgrade when Stripe lets the pending update expire unpaid', async () => {
      answerUpgrade(paid, { needsAction: true });
      const change = await changeTo(paid.userId, DIAMOND);
      expect(change.statusCode).toBe(200);
      const expired = { ...stripe.state.subscriptions.get(paid.stripeSubscriptionId), pending_update: null };
      stripe.state.subscriptions.set(paid.stripeSubscriptionId, expired);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED, expired));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should use the founder DIAMOND price for a founder', async () => {
      const founder = seedPaid({ key: 'f', founder: true });
      answerUpgrade(founder, { needsAction: false });

      await changeTo(founder.userId, DIAMOND);

      expect(updateCall()[1].items[0].price).toBe(priceIdOf(DIAMOND, MONTHLY, true));
    });

    describe('from STARTER with the founder window still stored', () => {
      let starter;

      beforeEach(() => {
        starter = seedPaid({ key: 's', tier: STARTER, subscription: { founderEligibleUntil: FOUNDER_WINDOW_END } });
      });

      it('should switch Stripe to the list price', async () => {
        answerUpgrade(starter, { needsAction: false });

        await changeTo(starter.userId, DIAMOND);

        expect(updateCall()[1].items[0].price).toBe(priceIdOf(DIAMOND, MONTHLY));
      });

      it('should store the list price without the founder flag', async () => {
        answerUpgrade(starter, { needsAction: false });

        await changeTo(starter.userId, DIAMOND);

        expect(storedRow(starter.trainerId)).toMatchObject({ tier: DIAMOND, priceAmount: amountOf(DIAMOND, MONTHLY), founderPricing: false });
      });
    });

    it('should answer 502 platformPlan.checkoutFailed and leave no pending change when Stripe refuses the update', async () => {
      stripe.subscriptions.update.mockRejectedValueOnce(stripeApiError());

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(502);
      expect(res.json().messageCode).toBe('platformPlan.checkoutFailed');
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: PRO, pendingTier: null, stripePendingInvoiceId: null });
    });

    it('should refuse another change while one is pending with 409 changeNotAllowed', async () => {
      await world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: { pendingTier: DIAMOND, stripePendingInvoiceId: UPGRADE_INVOICE_ID } });

      const res = await changeTo(paid.userId, STARTER);

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code);
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('should refuse a change while a renewal is unpaid with 409 changeNotAllowed', async () => {
      await world.prisma.platformSubscription.updateMany({ where: { trainerId: paid.trainerId }, data: { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: NOW } });

      const res = await changeTo(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe(PLATFORM_PLAN_ERRORS.CHANGE_NOT_ALLOWED.code);
    });
  });

  describe('GET /trainer/platform-plan/change/preview (criterion 7)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid();
      stripe.state.previewAmountDue = PRORATION_CENTS;
    });

    it('should answer the proration Stripe previews for an upgrade', async () => {
      const res = await preview(paid.userId, DIAMOND);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ tier: DIAMOND, kind: TIER_CHANGE_KINDS.UPGRADE, amount: PRORATION_AMOUNT, effectiveAt: TODAY_SAO_PAULO });
    });

    it('should preview the same item and price the change would set', async () => {
      await preview(paid.userId, DIAMOND);
      const [params] = stripe.invoices.createPreview.mock.calls[0] ?? [];

      expect(params).toEqual(
        expect.objectContaining({
          subscription: paid.stripeSubscriptionId,
          subscription_details: expect.objectContaining({
            items: [expect.objectContaining({ id: subscriptionItemIdOf(paid.stripeSubscriptionId), price: priceIdOf(DIAMOND, MONTHLY) })],
          }),
        }),
      );
    });

    it.each([
      ['the list price for a STARTER trainer still inside the founder window', { tier: STARTER, subscription: { founderEligibleUntil: FOUNDER_WINDOW_END } }, false],
      ['the founder price for a PRO founder', { tier: PRO, founder: true }, true],
    ])('should preview DIAMOND at %s', async (_label, spec, founderPrice) => {
      const trainer = seedPaid({ key: 'p', ...spec });

      await preview(trainer.userId, DIAMOND);
      const [params] = stripe.invoices.createPreview.mock.calls[0] ?? [];

      expect(params.subscription_details.items[0].price).toBe(priceIdOf(DIAMOND, MONTHLY, founderPrice));
    });

    it('should change nothing at Stripe', async () => {
      await preview(paid.userId, DIAMOND);

      expect(stripe.invoices.createPreview).toHaveBeenCalledOnce();
      expect(stripe.subscriptions.update).not.toHaveBeenCalled();
    });

    it('should answer a downgrade with no amount and the renewal day, without asking Stripe', async () => {
      const res = await preview(paid.userId, STARTER);

      expect(res.json()).toEqual({ tier: STARTER, kind: TIER_CHANGE_KINDS.DOWNGRADE, amount: null, effectiveAt: formatDateOnly(PERIOD_END) });
      expect(stripe.invoices.createPreview).not.toHaveBeenCalled();
    });
  });

  describe('downgrade DIAMOND → STARTER (criterion 8)', () => {
    let paid;

    beforeEach(() => {
      paid = seedPaid({ tier: DIAMOND });
      for (let index = 0; index < STUDENT_COUNT; index += 1) {
        seedStudent(world, paid.trainerId, `student-${String(index).padStart(2, '0')}`, { lastWorkoutAt: new Date(NOW.getTime() - index * DAY_MS) });
      }
    });

    const renewOnStarter = async () => {
      stripe.state.subscriptions.set(
        paid.stripeSubscriptionId,
        stripeSubscription({ id: paid.stripeSubscriptionId, customer: paid.customerId, tier: STARTER, periodStart: PERIOD_END, periodEnd: NEXT_PERIOD_END, trainerId: paid.trainerId }),
      );
      const renewal = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: STARTER,
        amount: Math.round(amountOf(STARTER, MONTHLY) * 100),
        paymentIntent: 'pi_renewal_a',
        periodStart: PERIOD_END,
        periodEnd: NEXT_PERIOD_END,
        paidAt: PERIOD_END,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, renewal);
      vi.setSystemTime(new Date(PERIOD_END.getTime() + 60 * 1000));
      return postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, renewal));
    };

    it('should switch the Stripe price to STARTER without proration', async () => {
      await changeTo(paid.userId, STARTER);
      const [subscriptionId, params] = updateCall();

      expect(subscriptionId).toBe(paid.stripeSubscriptionId);
      expect(params).toEqual(
        expect.objectContaining({
          items: [expect.objectContaining({ id: subscriptionItemIdOf(paid.stripeSubscriptionId), price: priceIdOf(STARTER, MONTHLY) })],
          proration_behavior: PRORATION.NONE,
        }),
      );
    });

    it('should keep DIAMOND with STARTER pending until the renewal is paid', async () => {
      const res = await changeTo(paid.userId, STARTER);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ tier: DIAMOND, pendingTier: STARTER });
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, pendingTier: STARTER });
      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(STUDENT_COUNT);
    });

    it('should move to STARTER with its price and the new period when the renewal invoice is paid', async () => {
      await changeTo(paid.userId, STARTER);

      const res = await renewOnStarter();

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({
        tier: STARTER,
        pendingTier: null,
        priceAmount: amountOf(STARTER, MONTHLY),
        currentPeriodStart: PERIOD_END,
        currentPeriodEnd: NEXT_PERIOD_END,
      });
    });

    it('should enforce the STARTER student cap once the downgrade applies', async () => {
      await changeTo(paid.userId, STARTER);

      await renewOnStarter();

      expect(activeStudentIds(world, paid.trainerId)).toHaveLength(PLAN_LIMITS.STARTER.studentCap);
    });

    it('should undo the pending downgrade when the current tier is posted again, switching the price back', async () => {
      await changeTo(paid.userId, STARTER);
      stripe.subscriptions.update.mockClear();

      const res = await changeTo(paid.userId, DIAMOND);
      const [, params] = updateCall();

      expect(res.json()).toMatchObject({ tier: DIAMOND, pendingTier: null });
      expect(params).toEqual(
        expect.objectContaining({
          items: [expect.objectContaining({ price: priceIdOf(DIAMOND, MONTHLY) })],
          proration_behavior: PRORATION.NONE,
        }),
      );
      expect(storedRow(paid.trainerId).pendingTier).toBeNull();
    });
  });

  describe('outgrown-tier renewal guard', () => {
    it('should keep DIAMOND when a renewal invoice billed for PRO is paid but Stripe holds DIAMOND and no downgrade was asked', async () => {
      const paid = seedPaid({ tier: DIAMOND, subscription: { upgradedFromTier: null } });
      const staleRenewal = stripeInvoice({
        id: RENEWAL_INVOICE_ID,
        subscription: paid.stripeSubscriptionId,
        customer: paid.customerId,
        tier: PRO,
        amount: Math.round(amountOf(PRO, MONTHLY) * 100),
        paymentIntent: 'pi_renewal_a',
        periodStart: PERIOD_START,
        periodEnd: PERIOD_END,
        paidAt: NOW,
      });
      stripe.state.invoices.set(RENEWAL_INVOICE_ID, staleRenewal);

      const res = await postEvent(stripeEvent(STRIPE_EVENT_TYPES.INVOICE_PAID, staleRenewal));

      expect(res.statusCode).toBe(200);
      expect(storedRow(paid.trainerId)).toMatchObject({ tier: DIAMOND, priceAmount: amountOf(DIAMOND, MONTHLY) });
      expect(world.rows('platformSubscriptionPayment', { stripeInvoiceId: RENEWAL_INVOICE_ID })).toHaveLength(1);
    });
  });
});
