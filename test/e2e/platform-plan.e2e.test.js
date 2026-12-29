import 'dotenv/config';
import { beforeAll, afterAll, beforeEach, afterEach, describe, it, expect } from 'vitest';
import { prisma } from '../../src/db.js';
import { setupApp } from '../helpers/setup-app.js';
import { cleanDatabase } from '../helpers/db-cleanup.js';
import { signupVerified } from '../helpers/signup-user.js';
import { DAY_MS, enableBilling, restoreBillingConfig } from '../helpers/platform-billing-fixtures.js';
import { amountOf, checkoutUrlOf, createStripeFake, hostedInvoiceUrlOf, restoreStripeConfig, seedInvoiceCards, stripePaymentMethod, stripeSubscription, useStripeConfig } from '../helpers/stripe-billing-fixtures.js';
import { useIncludablePayments } from '../helpers/stripe-review-fixes-fakes.js';

const hasDatabaseUrl = !!process.env.DATABASE_URL;
const e2eDescribe = hasDatabaseUrl ? describe : describe.skip;

e2eDescribe('e2e: platform plan routes', () => {
  let app;
  let stripe;

  beforeAll(async () => {
    useStripeConfig();
    stripe = createStripeFake();
    app = await setupApp({ logger: false, stripe });
  });

  afterAll(async () => {
    if (app) await app.close();
    restoreStripeConfig();
  });

  beforeEach(async () => {
    await cleanDatabase();
    stripe.reset();
  });

  afterEach(() => {
    restoreBillingConfig();
  });

  // ─── Helpers ───────────────────────────────────────────────────────────────

  async function createTrainerWithToken() {
    const email = `trainer+platplan+${Date.now()}@example.com`;
    const password = 'StrongPassw0rd!';

    const signupRes = await signupVerified(app, {
      method: 'POST',
      url: '/auth/signup',
      payload: { email, password },
    });
    expect(signupRes.statusCode).toBe(201);
    const { user: { id: userId }, token: { accessToken } } = signupRes.json();

    const becomeRes = await app.inject({
      method: 'PATCH',
      url: '/become-trainer',
      headers: { authorization: `Bearer ${accessToken}` },
    });
    expect(becomeRes.statusCode).toBe(200);
    const { token: { accessToken: trainerToken } } = becomeRes.json();

    const trainerRecord = await prisma.trainer.findUnique({
      where: { userId },
      select: { id: true },
    });

    return { userId, trainerId: trainerRecord.id, accessToken: trainerToken };
  }

  async function seedStripePaidPlan(trainerId, stripeSubscriptionId, tier = 'PRO') {
    const periodStart = new Date(Math.floor(Date.now() / 1000) * 1000 - 15 * DAY_MS);
    const periodEnd = new Date(periodStart.getTime() + 30 * DAY_MS);
    const customer = `cus_${stripeSubscriptionId}`;
    stripe.state.subscriptions.set(stripeSubscriptionId, stripeSubscription({ id: stripeSubscriptionId, customer, tier, periodStart, periodEnd, trainerId }));
    const data = {
      tier,
      status: 'ACTIVE',
      stripeCustomerId: customer,
      stripeSubscriptionId,
      billingCycle: 'MONTHLY',
      priceAmount: amountOf(tier, 'MONTHLY'),
      currentPeriodStart: periodStart,
      currentPeriodEnd: periodEnd,
    };
    await prisma.platformSubscription.upsert({ where: { trainerId }, create: { trainerId, ...data }, update: data });
  }

  async function createStudentWithToken() {
    const email = `student+platplan+${Date.now()}@example.com`;
    const signupRes = await signupVerified(app, {
      method: 'POST',
      url: '/auth/signup',
      payload: { email, password: 'StrongPassw0rd!' },
    });
    expect(signupRes.statusCode).toBe(201);
    return signupRes.json();
  }

  // ─── GET /trainer/platform-plan ────────────────────────────────────────────

  describe('GET /trainer/platform-plan', () => {
    it('returns 200 with FREE plan defaults for a trainer without a subscription row', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      // why: become-trainer creates a FREE row now; a legacy trainer has no row and still reads as FREE.
      await prisma.platformSubscription.deleteMany({ where: { trainerId } });

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('FREE');
      expect(body.status).toBe('ACTIVE');
      expect(body.limits.studentCap).toBe(3);
      expect(body.limits.branding).toBe(false);
      expect(body.limits.championships).toBe(false);
      expect(body.usage.students.active).toBe(0);
      expect(body.usage.students.cap).toBe(3);
      expect(body.usage.aiActions.total).toBe(0);
      expect(body.cancelAtPeriodEnd).toBe(false);
    });

    it('returns the open invoice of a pending upgrade in pendingUpgradePayment', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      const invoiceId = 'in_e2e_pending_upgrade';
      const subscriptionId = 'sub_e2e_pending_upgrade';
      const expiresAt = 1798652609;
      await seedStripePaidPlan(trainerId, subscriptionId);
      await prisma.platformSubscription.update({ where: { trainerId }, data: { pendingTier: 'DIAMOND', stripePendingInvoiceId: invoiceId } });
      useIncludablePayments(stripe);
      Object.assign(stripe.state.subscriptions.get(subscriptionId), { latest_invoice: invoiceId, pending_update: { expires_at: expiresAt, subscription_items: [] } });
      stripe.state.invoices.set(invoiceId, { id: invoiceId, object: 'invoice', status: 'open', amount_due: 6000, amount_remaining: 6000, hosted_invoice_url: hostedInvoiceUrlOf(invoiceId) });

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().pendingUpgradePayment).toEqual({ amount: 60, invoiceUrl: hostedInvoiceUrlOf(invoiceId), expiresAt: new Date(expiresAt * 1000).toISOString() });
    });

    it('returns 401 without auth', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
      });
      expect(res.statusCode).toBe(401);
    });

    it('returns 403 for non-trainer role', async () => {
      const { token: { accessToken } } = await createStudentWithToken();

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });
      expect(res.statusCode).toBe(403);
    });

    it('returns null limits for DIAMOND tier (unlimited)', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();

      // Set trainer to DIAMOND in DB directly
      await prisma.platformSubscription.upsert({
        where: { trainerId },
        create: { trainerId, tier: 'DIAMOND', status: 'ACTIVE' },
        update: { tier: 'DIAMOND', status: 'ACTIVE' },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('DIAMOND');
      expect(body.limits.studentCap).toBeNull();
      expect(body.limits.aiActionsPerStudent).toBeNull();
    });
  });

  // ─── POST /trainer/platform-plan/checkout ─────────────────────────────────

  describe('POST /trainer/platform-plan/checkout', () => {
    beforeEach(() => {
      enableBilling();
    });

    it('returns 200 with the Stripe checkout URL for a PRO checkout', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/checkout',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: { tier: 'PRO' },
      });

      expect(res.statusCode).toBe(200);
      const { stripeCheckoutSessionId } = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(res.json()).toMatchObject({ checkoutUrl: checkoutUrlOf(stripeCheckoutSessionId), amount: amountOf('PRO', 'MONTHLY') });
    });

    it('returns 400 for missing tier', async () => {
      const { accessToken } = await createTrainerWithToken();

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/checkout',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 400 for FREE tier (not allowed in checkout)', async () => {
      const { accessToken } = await createTrainerWithToken();

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/checkout',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: { tier: 'FREE' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 401 without auth', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/checkout',
        payload: { tier: 'PRO' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  // ─── POST /trainer/platform-plan/cancel ───────────────────────────────────

  describe('POST /trainer/platform-plan/cancel', () => {
    beforeEach(() => {
      enableBilling();
    });

    it('returns 200 with cancelAtPeriodEnd=true for active paid subscription', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      await seedStripePaidPlan(trainerId, 'sub_e2e_plan_cancel');

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/cancel',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.cancelAtPeriodEnd).toBe(true);

      // Verify DB was updated
      const sub = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(sub.cancelAtPeriodEnd).toBe(true);
    });

    it('returns 401 without auth', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/cancel',
      });
      expect(res.statusCode).toBe(401);
    });
  });

  describe('POST /trainer/platform-plan/reactivate', () => {
    const SUBSCRIPTION_ID = 'sub_e2e_plan_reactivate';
    const post = (action, accessToken) =>
      app.inject({
        method: 'POST',
        url: `/trainer/platform-plan/${action}`,
        headers: accessToken ? { authorization: `Bearer ${accessToken}` } : {},
      });

    beforeEach(() => {
      enableBilling();
    });

    it('returns 200 with the next charge and takes the cancellation back', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      await seedStripePaidPlan(trainerId, SUBSCRIPTION_ID);
      const customer = `cus_${SUBSCRIPTION_ID}`;
      const defaultCard = stripePaymentMethod({ id: 'pm_e2e', customer, created: new Date(), card: { exp_year: new Date().getFullYear() + 5 } });
      seedInvoiceCards(stripe, { customerId: customer, paymentIntentId: 'pi_e2e', payingCard: null, defaultCard });
      expect((await post('cancel', accessToken)).json().cancelAtPeriodEnd).toBe(true);

      const res = await post('reactivate', accessToken);

      const sub = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        cancelAtPeriodEnd: false,
        nextChargeAt: sub.currentPeriodEnd.toISOString(),
        nextChargeAmount: amountOf('PRO', 'MONTHLY'),
        cardStatus: 'OK',
        card: { brand: 'visa', last4: '4242' },
      });
      expect(sub.cancelAtPeriodEnd).toBe(false);
    });

    it('returns 409 in the unified error shape for a plan that is not paid', async () => {
      const { accessToken } = await createTrainerWithToken();

      const res = await post('reactivate', accessToken);

      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: 'PLATFORM_PLAN_NO_PAID_SUBSCRIPTION', messageCode: 'resource.conflict', message: expect.any(String) });
    });

    it('returns 401 without auth', async () => {
      const res = await post('reactivate');

      expect(res.statusCode).toBe(401);
    });
  });

  // ─── POST /trainer/platform-plan/change ───────────────────────────────────

  describe('POST /trainer/platform-plan/change', () => {
    beforeEach(() => {
      enableBilling();
    });

    it('returns 200 and upgrades tier when trainer has an active Stripe subscription', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      await seedStripePaidPlan(trainerId, 'sub_e2e_plan_change');

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/change',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: { tier: 'DIAMOND' },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('DIAMOND');

      const sub = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(sub.tier).toBe('DIAMOND');
    });

    it('returns 400 platformPlan.invalidTier for the retired PLATINUM tier and keeps the plan', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();
      await seedStripePaidPlan(trainerId, 'sub_e2e_plan_platinum');

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/change',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: { tier: 'PLATINUM' },
      });

      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({
        error: 'INVALID_TIER',
        messageCode: 'platformPlan.invalidTier',
        message: expect.any(String),
      });
      const sub = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(sub).toMatchObject({ tier: 'PRO', pendingTier: null });
    });

    it('returns 400 for invalid tier', async () => {
      const { accessToken } = await createTrainerWithToken();

      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/change',
        headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
        payload: { tier: 'INVALID_TIER' },
      });
      expect(res.statusCode).toBe(400);
    });

    it('returns 401 without auth', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/trainer/platform-plan/change',
        payload: { tier: 'DIAMOND' },
      });
      expect(res.statusCode).toBe(401);
    });
  });

  // ─── Past-due grace: check-on-read ────────────────────────────────────────

  describe('Past-due grace period', () => {
    it('returns FREE tier when PAST_DUE subscription has pastDueSince older than 7 days', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();

      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await prisma.platformSubscription.upsert({
        where: { trainerId },
        create: {
          trainerId,
          tier: 'PRO',
          status: 'PAST_DUE',
          pastDueSince: eightDaysAgo,
        },
        update: {
          tier: 'PRO',
          status: 'PAST_DUE',
          pastDueSince: eightDaysAgo,
        },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('FREE');
      expect(body.status).toBe('ACTIVE');

      // Verify DB was updated by grace flip
      const sub = await prisma.platformSubscription.findUnique({ where: { trainerId } });
      expect(sub.tier).toBe('FREE');
      expect(sub.status).toBe('ACTIVE');
    });

    it('keeps PRO tier when PAST_DUE subscription is within 7-day grace', async () => {
      const { trainerId, accessToken } = await createTrainerWithToken();

      const threeDaysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      await prisma.platformSubscription.upsert({
        where: { trainerId },
        create: {
          trainerId,
          tier: 'PRO',
          status: 'PAST_DUE',
          pastDueSince: threeDaysAgo,
        },
        update: {
          tier: 'PRO',
          status: 'PAST_DUE',
          pastDueSince: threeDaysAgo,
        },
      });

      const res = await app.inject({
        method: 'GET',
        url: '/trainer/platform-plan',
        headers: { authorization: `Bearer ${accessToken}` },
      });

      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.tier).toBe('PRO');
      expect(body.status).toBe('PAST_DUE');
    });
  });
});
