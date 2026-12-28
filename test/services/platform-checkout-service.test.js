import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import {
  buildCheckoutTerms,
  cancelPendingCheckout,
  createBillingCheckout,
  expireOpenSession,
} from '../../src/services/platform-checkout-service.js';
import { getBillingSettings } from '../../src/helpers/platform-billing.js';
import { ASAAS_CYCLES, PLATFORM_PLAN_ERRORS, PLATFORM_PLAN_TIERS, PLATFORM_SUBSCRIPTION_STATUSES } from '../../src/constants/platform-plan.js';
import { createBillingWorld } from '../helpers/platform-billing-world.js';
import { wrapBillingPrisma } from '../helpers/platform-billing-review-world.js';
import {
  BETA_END,
  BETA_END_DATE,
  DAY_MS,
  FIRST_CHARGE_DATE_AFTER_BETA,
  FOUNDER_EXPIRY_AFTER_BETA,
  FOUNDER_PRICES,
  LIST_PRICES,
  enableBilling,
  restoreBillingConfig,
  seedTrainer,
} from '../helpers/platform-billing-fixtures.js';
import {
  createStripeFake,
  priceIdOf,
  restoreStripeConfig,
  stripeApiError,
  stripeCheckoutSession,
  stripeMissingError,
  useStripeConfig,
} from '../helpers/stripe-billing-fixtures.js';

const { FREE, STARTER, PRO, DIAMOND, BETA } = PLATFORM_PLAN_TIERS;
const { ACTIVE, TRIALING } = PLATFORM_SUBSCRIPTION_STATUSES;
const { MONTHLY, YEARLY } = ASAAS_CYCLES;
const BEFORE_BETA_END = new Date('2027-01-10T15:00:00.000Z');
const AFTER_FOUNDER_WINDOW = new Date(FOUNDER_EXPIRY_AFTER_BETA.getTime() + DAY_MS);
const TODAY_BEFORE_BETA_END = '2027-01-10';
const OLD_SESSION_ID = 'cs_old_checkout';
const CUSTOMER_ID = 'cus_checkout_service';
const UNKNOWN_TRAINER_ID = 'trainer-unknown';
const INVALID_TIER = { error: 'INVALID_TIER', messageCode: 'platformPlan.invalidTier', httpStatus: 400 };
const TRAINER_NOT_FOUND = { error: 'TRAINER_NOT_FOUND', messageCode: 'trainer.notFound', httpStatus: 404 };
const CHECKOUT_FAILED = { messageCode: 'platformPlan.checkoutFailed', httpStatus: 502 };

// Matches the AppError built from a PLATFORM_PLAN_ERRORS definition.
function planError(definition) {
  return { error: definition.code, messageCode: definition.messageCode, httpStatus: definition.status };
}

describe('platform-checkout-service', () => {
  describe('buildCheckoutTerms', () => {
    beforeEach(() => {
      enableBilling({ betaEndDate: BETA_END_DATE });
    });

    afterEach(() => {
      restoreBillingConfig();
    });

    const termsOf = (subscription, { tier = PRO, billingCycle = MONTHLY, now = BEFORE_BETA_END } = {}) =>
      buildCheckoutTerms(subscription, { tier, billingCycle, now, settings: getBillingSettings() });

    it('should defer the first charge of a BETA trainer to BETA_END_DATE plus the founder grace, at the founder price', () => {
      expect(termsOf({ tier: BETA })).toEqual({
        amount: FOUNDER_PRICES.PRO.monthly,
        founderApplied: true,
        firstChargeAt: FOUNDER_EXPIRY_AFTER_BETA,
        firstChargeDate: FIRST_CHARGE_DATE_AFTER_BETA,
        founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
      });
    });

    it('should charge a BETA trainer today once BETA_END_DATE has passed', () => {
      const now = new Date(BETA_END.getTime() + DAY_MS);

      expect(termsOf({ tier: BETA }, { now })).toMatchObject({ firstChargeAt: null, founderApplied: true });
    });

    it('should charge today at the list price a trainer who never was BETA', () => {
      expect(termsOf({ tier: FREE, founderEligibleUntil: null })).toEqual({
        amount: LIST_PRICES.PRO.monthly,
        founderApplied: false,
        firstChargeAt: null,
        firstChargeDate: TODAY_BEFORE_BETA_END,
        founderEligibleUntil: null,
      });
    });

    it('should charge the list price to a trainer on trial who never was BETA', () => {
      const trialing = { tier: DIAMOND, status: TRIALING, founderEligibleUntil: null };

      expect(termsOf(trialing, { tier: DIAMOND })).toMatchObject({ amount: LIST_PRICES.DIAMOND.monthly, founderApplied: false });
    });

    it('should charge the founder price to a former BETA trainer inside the founder window and keep that window', () => {
      const founderEligibleUntil = new Date(BEFORE_BETA_END.getTime() + 10 * DAY_MS);

      expect(termsOf({ tier: FREE, founderEligibleUntil })).toMatchObject({ amount: FOUNDER_PRICES.PRO.monthly, founderApplied: true, founderEligibleUntil });
    });

    it('should charge the list price once the founder window has expired', () => {
      const founderEligibleUntil = new Date(AFTER_FOUNDER_WINDOW.getTime() - 2 * DAY_MS);

      expect(termsOf({ tier: FREE, founderEligibleUntil }, { now: AFTER_FOUNDER_WINDOW })).toMatchObject({ amount: LIST_PRICES.PRO.monthly, founderApplied: false });
    });

    it('should price the yearly cycle at the yearly price', () => {
      expect(termsOf({ tier: BETA }, { billingCycle: YEARLY })).toMatchObject({ amount: FOUNDER_PRICES.PRO.yearly });
    });

    it('should sell STARTER at the list price even to a BETA trainer, keeping the founder window', () => {
      expect(termsOf({ tier: BETA }, { tier: STARTER })).toMatchObject({
        amount: LIST_PRICES.STARTER.monthly,
        founderApplied: false,
        founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA,
      });
    });

    it('should neither defer the charge nor open a founder window when BETA_END_DATE is not configured', () => {
      enableBilling({ betaEndDate: null });

      expect(termsOf({ tier: BETA })).toMatchObject({ firstChargeAt: null, founderEligibleUntil: null });
    });
  });

  describe('expireOpenSession', () => {
    let stripe;

    beforeEach(() => {
      stripe = createStripeFake();
    });

    it('should answer true without calling Stripe when there is no session', async () => {
      await expect(expireOpenSession(stripe, null)).resolves.toBe(true);
      expect(stripe.checkout.sessions.retrieve).not.toHaveBeenCalled();
    });

    it('should expire an open session and answer true', async () => {
      stripe.state.sessions.set(OLD_SESSION_ID, stripeCheckoutSession({ id: OLD_SESSION_ID, customer: CUSTOMER_ID, trainerId: 'trainer-a', status: 'open' }));

      await expect(expireOpenSession(stripe, OLD_SESSION_ID)).resolves.toBe(true);
      expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith(OLD_SESSION_ID);
    });

    it('should answer false for a session that was already paid, without expiring it', async () => {
      stripe.state.sessions.set(OLD_SESSION_ID, stripeCheckoutSession({ id: OLD_SESSION_ID, customer: CUSTOMER_ID, trainerId: 'trainer-a', status: 'complete' }));

      await expect(expireOpenSession(stripe, OLD_SESSION_ID)).resolves.toBe(false);
      expect(stripe.checkout.sessions.expire).not.toHaveBeenCalled();
    });

    it('should count a session Stripe no longer knows as expired', async () => {
      stripe.checkout.sessions.retrieve.mockRejectedValueOnce(stripeMissingError(OLD_SESSION_ID));

      await expect(expireOpenSession(stripe, OLD_SESSION_ID)).resolves.toBe(true);
    });

    it('should fail with 502 checkoutFailed on any other Stripe failure', async () => {
      stripe.checkout.sessions.retrieve.mockRejectedValueOnce(stripeApiError());

      await expect(expireOpenSession(stripe, OLD_SESSION_ID)).rejects.toMatchObject(CHECKOUT_FAILED);
    });
  });

  describe('createBillingCheckout and cancelPendingCheckout on a world', () => {
    let world;
    let stripe;
    let trainerId;

    const seedPlan = (subscription) => {
      ({ trainerId } = seedTrainer(world, { subscription }));
    };
    const checkout = (overrides = {}) => createBillingCheckout(world.prisma, stripe, { trainerId, tier: PRO, billingCycle: MONTHLY, ...overrides });
    const storedSubscription = () => world.row('platformSubscription', { trainerId });
    const sessionParams = () => stripe.checkout.sessions.create.mock.calls[0][0];
    const seedOpenSession = (status = 'open') =>
      stripe.state.sessions.set(OLD_SESSION_ID, stripeCheckoutSession({ id: OLD_SESSION_ID, customer: CUSTOMER_ID, trainerId, status }));
    const seedPendingCheckout = (overrides = {}) =>
      seedPlan({
        tier: FREE,
        status: ACTIVE,
        stripeCustomerId: CUSTOMER_ID,
        stripeCheckoutSessionId: OLD_SESSION_ID,
        checkoutPendingSince: new Date(BEFORE_BETA_END.getTime() - DAY_MS / 2),
        billingCycle: MONTHLY,
        priceAmount: LIST_PRICES.PRO.monthly,
        founderPricing: false,
        ...overrides,
      });

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(BEFORE_BETA_END);
      useStripeConfig();
      world = createBillingWorld();
      stripe = createStripeFake();
      enableBilling({ betaEndDate: BETA_END_DATE });
    });

    afterEach(() => {
      restoreBillingConfig();
      restoreStripeConfig();
      vi.useRealTimers();
    });

    describe('checkout: rows it starts from', () => {
      it('should create the FREE row a trainer without a subscription starts from and keep the tier FREE', async () => {
        seedPlan(null);

        await checkout();

        expect(storedSubscription()).toMatchObject({ tier: FREE, status: ACTIVE, checkoutPendingSince: BEFORE_BETA_END });
      });

      it('should let a trainer on the DIAMOND trial check out DIAMOND at the list price', async () => {
        seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(BEFORE_BETA_END.getTime() + 5 * DAY_MS) });

        const result = await checkout({ tier: DIAMOND });

        expect(result.amount).toBe(LIST_PRICES.DIAMOND.monthly);
        expect(sessionParams().line_items).toEqual([{ price: priceIdOf(DIAMOND, MONTHLY), quantity: 1 }]);
      });

      it('should keep the trial running until the checkout is paid', async () => {
        seedPlan({ tier: DIAMOND, status: TRIALING, trialEndsAt: new Date(BEFORE_BETA_END.getTime() + 5 * DAY_MS) });

        await checkout({ tier: DIAMOND });

        expect(storedSubscription()).toMatchObject({ tier: DIAMOND, status: TRIALING, checkoutPendingSince: BEFORE_BETA_END });
      });
    });

    describe('checkout: 409 checkoutAlreadyActive only for a paid subscription', () => {
      it('should answer 409 for a paid subscription even when the same tier is asked, without reaching Stripe', async () => {
        seedPlan({ tier: PRO, status: ACTIVE, stripeCustomerId: CUSTOMER_ID, stripeSubscriptionId: 'sub_paid', billingCycle: MONTHLY });

        await expect(checkout({ tier: PRO })).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE));
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
      });

      it('should answer 409 for a paid plan still billed through Asaas', async () => {
        seedPlan({ tier: PRO, status: ACTIVE, asaasSubscriptionId: 'sub_legacy_asaas', billingCycle: MONTHLY });

        await expect(checkout()).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE));
      });

      it('should answer 409 for a BETA trainer whose bought plan already waits in its Stripe trial', async () => {
        seedPlan({ tier: BETA, status: ACTIVE, pendingTier: PRO, stripeCustomerId: CUSTOMER_ID, stripeSubscriptionId: 'sub_trial' });

        await expect(checkout({ tier: DIAMOND })).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_ALREADY_ACTIVE));
        expect(storedSubscription()).toMatchObject({ tier: BETA, pendingTier: PRO, stripeSubscriptionId: 'sub_trial' });
      });

      it('should replace a pending checkout instead of answering 409', async () => {
        seedPendingCheckout();
        seedOpenSession();

        const result = await checkout();

        expect(result.subscriptionId).not.toBe(OLD_SESSION_ID);
        expect(storedSubscription().stripeCheckoutSessionId).toBe(result.subscriptionId);
      });

      it('should not answer 409 for a FREE row that still points at an old subscription', async () => {
        seedPlan({ tier: FREE, status: ACTIVE, stripeCustomerId: CUSTOMER_ID, stripeSubscriptionId: 'sub_old' });

        await expect(checkout()).resolves.toMatchObject({ amount: LIST_PRICES.PRO.monthly });
      });

      it('should let a BETA trainer replace the checkout they opened, at the founder price of the new tier', async () => {
        seedPendingCheckout({ tier: BETA, founderPricing: true, priceAmount: FOUNDER_PRICES.PRO.monthly });
        seedOpenSession();

        await expect(checkout({ tier: DIAMOND })).resolves.toMatchObject({ amount: FOUNDER_PRICES.DIAMOND.monthly });
        expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith(OLD_SESSION_ID);
      });

      it('should answer 409 resource.conflict and keep the old checkout when its session was already paid', async () => {
        seedPendingCheckout();
        seedOpenSession('complete');

        await expect(checkout()).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT));
        expect(stripe.checkout.sessions.create).not.toHaveBeenCalled();
        expect(storedSubscription().stripeCheckoutSessionId).toBe(OLD_SESSION_ID);
      });
    });

    describe.each([
      ['a FREE trainer with no checkout', false],
      ['a FREE trainer with a pending checkout', true],
    ])('two checkouts submitted at the same time by %s', (_label, pending) => {
      let outcomes;

      beforeEach(async () => {
        if (pending) {
          seedPendingCheckout();
          seedOpenSession();
        } else {
          seedPlan({ tier: FREE, status: ACTIVE, stripeCustomerId: CUSTOMER_ID });
        }
        const prisma = wrapBillingPrisma(world.prisma, { serializeTransactions: true });

        outcomes = await Promise.allSettled([
          createBillingCheckout(prisma, stripe, { trainerId, tier: PRO, billingCycle: MONTHLY }),
          createBillingCheckout(prisma, stripe, { trainerId, tier: DIAMOND, billingCycle: MONTHLY }),
        ]);
      });

      const openSessionIds = () => [...stripe.state.sessions.values()].filter((session) => session.status === 'open').map((session) => session.id);

      it('should leave exactly one session open at Stripe, the one the row points at', () => {
        expect(openSessionIds()).toEqual([storedSubscription().stripeCheckoutSessionId]);
      });

      it('should let one checkout through and refuse the other only with a 409', () => {
        const refusals = outcomes.filter((outcome) => outcome.status === 'rejected').map((outcome) => outcome.reason?.httpStatus);

        expect(outcomes.some((outcome) => outcome.status === 'fulfilled')).toBe(true);
        expect(refusals.every((httpStatus) => httpStatus === 409)).toBe(true);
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
        expect(stripe.customers.create).not.toHaveBeenCalled();
      });

      it('should answer 404 trainer.notFound for an unknown trainer and create no row', async () => {
        seedPlan({ tier: FREE });

        await expect(checkout({ trainerId: UNKNOWN_TRAINER_ID })).rejects.toMatchObject(TRAINER_NOT_FOUND);
        expect(world.row('platformSubscription', { trainerId: UNKNOWN_TRAINER_ID })).toBeNull();
      });
    });

    describe('cancelPendingCheckout', () => {
      it('should answer no cancellation and no refund, and expire the session', async () => {
        seedPendingCheckout();
        seedOpenSession();

        await expect(cancelPendingCheckout(world.prisma, stripe, storedSubscription())).resolves.toEqual({ cancelAtPeriodEnd: false, refunded: false });
        expect(stripe.checkout.sessions.expire).toHaveBeenCalledWith(OLD_SESSION_ID);
      });

      it('should clear the checkout and its terms from the row and keep the tier and the customer', async () => {
        seedPendingCheckout();
        seedOpenSession();

        await cancelPendingCheckout(world.prisma, stripe, storedSubscription());

        expect(storedSubscription()).toMatchObject({
          tier: FREE,
          stripeCustomerId: CUSTOMER_ID,
          stripeCheckoutSessionId: null,
          checkoutPendingSince: null,
          billingCycle: null,
          priceAmount: null,
          founderPricing: false,
        });
      });

      it('should keep BETA and the founder window of a BETA trainer who drops the checkout', async () => {
        seedPendingCheckout({ tier: BETA, founderPricing: true, founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA });
        seedOpenSession();

        await cancelPendingCheckout(world.prisma, stripe, storedSubscription());

        expect(storedSubscription()).toMatchObject({ tier: BETA, founderEligibleUntil: FOUNDER_EXPIRY_AFTER_BETA });
      });

      it('should put the checkout back and answer 409 when its session was paid in the meantime', async () => {
        seedPendingCheckout();
        seedOpenSession('complete');
        const read = storedSubscription();

        await expect(cancelPendingCheckout(world.prisma, stripe, read)).rejects.toMatchObject(planError(PLATFORM_PLAN_ERRORS.CHECKOUT_CONFLICT));
        expect(storedSubscription()).toMatchObject({ stripeCheckoutSessionId: OLD_SESSION_ID, checkoutPendingSince: read.checkoutPendingSince, priceAmount: read.priceAmount });
      });

      it('should keep the checkout on the row when Stripe fails to expire it', async () => {
        seedPendingCheckout();
        stripe.checkout.sessions.retrieve.mockRejectedValueOnce(stripeApiError());

        await expect(cancelPendingCheckout(world.prisma, stripe, storedSubscription())).rejects.toMatchObject(CHECKOUT_FAILED);
        expect(storedSubscription().stripeCheckoutSessionId).toBe(OLD_SESSION_ID);
      });
    });
  });
});
