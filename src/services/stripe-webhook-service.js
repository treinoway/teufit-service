/**
 * Stripe Webhook Service
 *
 * Applies the signed Stripe events of the trainer platform subscription. Every handler reads the current object from Stripe
 * (never trusting the event payload), then applies its writes and records the event in one transaction, so an event is
 * processed once and a failure leaves it unrecorded for Stripe to retry. Every write is guarded by the state that was read
 * (compare-and-set), so an older event can never overwrite a newer state. Stripe calls and emails run after the commit.
 *
 * All functions accept prisma first (DI); the Stripe client and the email handler are passed in.
 */

import { AppError } from '../errors/app-error.js';
import {
  ASAAS_PAYMENT_STATUSES,
  NO_UPGRADE_TO_UNDO,
  PLATFORM_BILLING_EVENTS,
  PLATFORM_BILLING_LOG_EVENTS,
  PLATFORM_PLAN_TIERS,
  PLATFORM_SUBSCRIPTION_STATUSES,
  isTierUpgrade,
} from '../constants/platform-plan.js';
import {
  LIVE_STRIPE_SUBSCRIPTION_STATUSES,
  STRIPE_BILLING_REASONS,
  STRIPE_ERRORS,
  STRIPE_EVENT_TYPES,
  STRIPE_INVOICE_STATUSES,
  STRIPE_SUBSCRIPTION_STATUSES,
  UNIQUE_VIOLATION_CODE,
} from '../constants/stripe-billing.js';
import { callStripe } from '../billing/stripe-client.js';
import {
  WITH_INVOICE_PAYMENTS,
  fromUnix,
  idOf,
  invoicePeriodStart,
  invoiceSubscriptionId,
  invoiceTrainerId,
  readSubscriptionTerms,
  toUnix,
} from '../billing/stripe-objects.js';
import { getBillingSettings } from '../helpers/platform-billing.js';
import { downgradeSubscriptionToFree, enforceStudentCapAfterDowngrade, reactivateStudentsUpToCap } from './platform-plan-service.js';
import { adoptPayingCardQuietly } from './platform-default-card-service.js';
import { recordOverdueInvoice, recordPaidInvoice } from './platform-payment-records.js';
import {
  cancelStripeSubscriptionQuietly,
  repriceAfterUpgradeUndone,
  revokeCurrentPeriod,
  undoRefundedUpgrade,
} from './platform-refund-service.js';
import { readReturnedRefund, reportReturnedRefund, restoreReturnedPayment } from './platform-refund-failure-service.js';
import { voidUnpaidInvoicesQuietly } from './platform-unpaid-invoice-service.js';
import { NO_BOUGHT_PLAN } from './platform-subscription-service.js';
import { NO_PENDING_CHANGE, loadLatestInvoice, upgradeToUndo, voidPendingInvoiceQuietly } from './platform-tier-change-service.js';
import { WITH_RECIPIENT, notifyOnce } from './platform-billing-notifications.js';

const TRANSACTION_TIMEOUT_MS = 15_000;
const LOG_PREFIX = '[stripe-webhook]';
const NO_OPEN_CHECKOUT = Object.freeze({ stripeCheckoutSessionId: null, checkoutPendingSince: null });
const NO_CHECKOUT_TERMS = Object.freeze({ ...NO_OPEN_CHECKOUT, billingCycle: null, priceAmount: null, founderPricing: false });

// Builds the 503 that makes Stripe deliver the event again later (its row is not ready yet).
function eventNotReady(message) {
  const { status, code, messageCode } = STRIPE_ERRORS.EVENT_NOT_READY;
  return new AppError({ httpStatus: status, error: code, messageCode, message });
}

// Whether the event was already processed (its id is recorded).
async function isProcessed(prisma, eventId) {
  return Boolean(await prisma.stripeWebhookEvent.findUnique({ where: { id: eventId } }));
}

// Applies the writes of an event and records it last, in one transaction; answers the after-commit work, or null when another delivery won.
async function applyAndRecord(deps, event, work) {
  try {
    return await deps.prisma.$transaction(
      async (tx) => {
        const afterCommit = await work(tx);
        await tx.stripeWebhookEvent.create({ data: { id: event.id, type: event.type, processedAt: new Date() } });
        return afterCommit ?? null;
      },
      { timeout: TRANSACTION_TIMEOUT_MS },
    );
  } catch (error) {
    if (error?.code === UNIQUE_VIOLATION_CODE && (await isProcessed(deps.prisma, event.id))) return null;
    throw error;
  }
}

// Processes an event: applies it and records it, then runs its after-commit work (Stripe calls, emails).
async function commitEvent(deps, event, work = async () => null) {
  const afterCommit = await applyAndRecord(deps, event, work);
  if (afterCommit) await afterCommit();
}

// Logs a payment Stripe took that no plan row holds, so it is checked (and refunded) by hand.
function reportOrphan(deps, event, context) {
  deps.logger.error({ event: PLATFORM_BILLING_LOG_EVENTS.ORPHAN_PAYMENT, stripeEventId: event.id, type: event.type, ...context }, `${LOG_PREFIX} no plan holds this payment; check it in the Stripe Dashboard`);
}

// Brings the active students in line with the cap of the new tier: extra ones are paused; paused ones come back only on a real upgrade.
async function syncStudentsToCap(tx, trainerId, { fromTier, toTier }) {
  await enforceStudentCapAfterDowngrade(tx, trainerId);
  if (isTierUpgrade(fromTier, toTier)) await reactivateStudentsUpToCap(tx, trainerId);
}

// Row data of a paid checkout: the Stripe subscription, its terms and period; a BETA trial keeps BETA with the bought tier pending.
function linkedCheckoutData(row, session, stripeSubscription, terms) {
  const linked = {
    ...NO_OPEN_CHECKOUT,
    ...NO_PENDING_CHANGE,
    ...NO_UPGRADE_TO_UNDO,
    stripeSubscriptionId: stripeSubscription.id,
    stripeCustomerId: idOf(session.customer) ?? row.stripeCustomerId,
    billingCycle: terms.cycle,
    priceAmount: terms.amount,
    founderPricing: terms.founder,
    status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
    pastDueSince: null,
    cancelAtPeriodEnd: Boolean(stripeSubscription.cancel_at_period_end),
  };
  const isBetaTrial = stripeSubscription.status === STRIPE_SUBSCRIPTION_STATUSES.TRIALING && row.tier === PLATFORM_PLAN_TIERS.BETA;
  if (isBetaTrial) return { ...linked, pendingTier: terms.tier, currentPeriodStart: fromUnix(stripeSubscription.trial_end), currentPeriodEnd: null };
  return { ...linked, tier: terms.tier, currentPeriodStart: terms.periodStart, currentPeriodEnd: terms.periodEnd };
}

// Whether Stripe took money for the invoice (an open or a zero invoice has no payment to record).
function isChargedInvoice(invoice) {
  return invoice?.status === STRIPE_INVOICE_STATUSES.PAID && Number(invoice.amount_paid) > 0;
}

// Whether the row holds the subscription by now (another delivery linked it after the row was read).
async function holdsSubscription(tx, row, stripeSubscriptionId) {
  const current = await tx.platformSubscription.findUnique({ where: { id: row.id } });
  return current?.stripeSubscriptionId === stripeSubscriptionId;
}

// Links the paid checkout to the row that holds its session and records its first payment; answers whether the row holds the subscription (onReleased runs when it let the session go).
async function linkPaidCheckout(tx, deps, event, { row, session, stripeSubscription, invoice, onReleased }) {
  const terms = readSubscriptionTerms(stripeSubscription);
  if (!terms || !LIVE_STRIPE_SUBSCRIPTION_STATUSES.includes(stripeSubscription.status)) {
    reportOrphan(deps, event, { trainerId: row.trainerId, stripeSubscriptionId: stripeSubscription.id, status: stripeSubscription.status });
    return false;
  }
  const data = linkedCheckoutData(row, session, stripeSubscription, terms);
  const { count } = await tx.platformSubscription.updateMany({ where: { id: row.id, stripeCheckoutSessionId: session.id }, data });
  if (count === 0 && !(await holdsSubscription(tx, row, stripeSubscription.id))) {
    onReleased();
    return false;
  }
  if (isChargedInvoice(invoice)) await recordPaidInvoice(tx, row, invoice, { tier: terms.tier, billingCycle: terms.cycle, isUpgrade: false, now: deps.now });
  if (count > 0) await syncStudentsToCap(tx, row.trainerId, { fromTier: row.tier, toTier: data.tier ?? row.tier });
  return true;
}

// Whether a cancel of this customer's checkout is in flight: the row let the session go and may give it back once it sees it paid.
function isCheckoutCancelInFlight(row, session) {
  if (!row?.stripeCustomerId || row.stripeCustomerId !== idOf(session.customer)) return false;
  return !row.stripeSubscriptionId && !row.checkoutPendingSince;
}

// Whether the first invoice of the session is a stored payment, so its invoice.paid already linked the checkout.
async function isLinkedByInvoice(prisma, session) {
  const stripeInvoiceId = idOf(session.invoice);
  return Boolean(stripeInvoiceId && (await prisma.platformSubscriptionPayment.findUnique({ where: { stripeInvoiceId } })));
}

// A completed session no row holds: ignored once linked, retried while its checkout row is still being saved, reported otherwise.
async function settleUnheldSession(deps, event, session) {
  if (await isLinkedByInvoice(deps.prisma, session)) return commitEvent(deps, event);
  const trainerId = session.client_reference_id ?? session.metadata?.trainerId ?? null;
  const row = trainerId ? await deps.prisma.platformSubscription.findUnique({ where: { trainerId } }) : null;
  if (row?.checkoutPendingSince && !row.stripeCheckoutSessionId) throw eventNotReady('The checkout of this session is still being saved.');
  if (isCheckoutCancelInFlight(row, session)) throw eventNotReady('The checkout of this session is being cancelled.');
  if (!row || row.stripeSubscriptionId !== idOf(session.subscription)) reportOrphan(deps, event, { trainerId, checkoutSessionId: session.id });
  return commitEvent(deps, event);
}

// checkout.session.completed: links the subscription Stripe holds now to the row that opened the session.
async function handleCheckoutCompleted(deps, event) {
  const session = event.data.object;
  const row = await deps.prisma.platformSubscription.findFirst({ where: { stripeCheckoutSessionId: session.id } });
  const subscriptionId = idOf(session.subscription);
  if (!row || !subscriptionId) return settleUnheldSession(deps, event, session);
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(subscriptionId));
  const invoice = await loadLatestInvoice(deps.stripe, stripeSubscription);
  const onReleased = () => reportOrphan(deps, event, { trainerId: row.trainerId, checkoutSessionId: session.id, stripeSubscriptionId: subscriptionId });
  return commitEvent(deps, event, async (tx) => {
    await linkPaidCheckout(tx, deps, event, { row, session, stripeSubscription, invoice, onReleased });
    return null;
  });
}

// checkout.session.expired: clears the open checkout of the row that still holds the session (a replaced session changes nothing).
async function handleCheckoutExpired(deps, event) {
  const session = event.data.object;
  return commitEvent(deps, event, async (tx) => {
    await tx.platformSubscription.updateMany({ where: { stripeCheckoutSessionId: session.id }, data: NO_CHECKOUT_TERMS });
    return null;
  });
}

// Whether a paid invoice starts a new billing period of the row (or the first one after a trial).
function startsNewPeriod(row, invoice) {
  if (!row.currentPeriodEnd) return true;
  return invoicePeriodStart(invoice).getTime() >= row.currentPeriodEnd.getTime();
}

// Applies a paid renewal: tier, price and period from the subscription Stripe holds, ACTIVE again, any pending change settled.
async function applyRenewal(tx, row, terms) {
  const { count } = await tx.platformSubscription.updateMany({
    where: { id: row.id, stripeSubscriptionId: row.stripeSubscriptionId, currentPeriodEnd: row.currentPeriodEnd },
    data: {
      tier: terms.tier,
      billingCycle: terms.cycle,
      priceAmount: terms.amount,
      founderPricing: terms.founder,
      currentPeriodStart: terms.periodStart,
      currentPeriodEnd: terms.periodEnd,
      status: PLATFORM_SUBSCRIPTION_STATUSES.ACTIVE,
      pastDueSince: null,
      ...NO_PENDING_CHANGE,
      ...NO_UPGRADE_TO_UNDO,
    },
  });
  if (count > 0) await syncStudentsToCap(tx, row.trainerId, { fromTier: row.tier, toTier: terms.tier });
}

// Tier a paid upgrade invoice moves the row to: the pending upgrade it settles, or a higher tier Stripe bills that no change waits for.
function upgradeTarget(row, invoice, terms) {
  if (row.pendingTier && row.stripePendingInvoiceId === invoice.id) return row.pendingTier;
  if (row.upgradePaymentIds?.includes(invoice.id) || !terms || !isTierUpgrade(row.tier, terms.tier)) return null;
  return terms.tier;
}

// Applies a paid proration invoice: the awaited upgrade, or the higher tier Stripe already bills (e.g. a lost race); otherwise it is only recorded.
async function applyUpgradeInvoice(tx, deps, { row, invoice, terms }) {
  const target = upgradeTarget(row, invoice, terms);
  await recordPaidInvoice(tx, row, invoice, { tier: target ?? terms?.tier ?? row.tier, billingCycle: null, isUpgrade: true, now: deps.now });
  if (!target) return;
  const { count } = await tx.platformSubscription.updateMany({
    where: { id: row.id, tier: row.tier, stripeSubscriptionId: row.stripeSubscriptionId, pendingTier: row.pendingTier, stripePendingInvoiceId: row.stripePendingInvoiceId },
    data: {
      tier: target,
      ...NO_PENDING_CHANGE,
      priceAmount: terms?.amount ?? row.priceAmount,
      founderPricing: row.founderPricing || Boolean(terms?.founder),
      ...upgradeToUndo(row, invoice.id),
    },
  });
  if (count > 0) await reactivateStudentsUpToCap(tx, row.trainerId);
}

// Records a paid invoice and applies what it pays for: an upgrade, a new period, or nothing more within the period (outgrown-tier guard).
async function applyPaidInvoice(tx, deps, { row, invoice, stripeSubscription }) {
  const terms = readSubscriptionTerms(stripeSubscription);
  if (invoice.billing_reason === STRIPE_BILLING_REASONS.UPDATE) return applyUpgradeInvoice(tx, deps, { row, invoice, terms });
  const newPeriod = startsNewPeriod(row, invoice);
  await recordPaidInvoice(tx, row, invoice, { tier: terms?.tier ?? row.tier, billingCycle: terms?.cycle ?? row.billingCycle, isUpgrade: false, now: deps.now });
  if (newPeriod && terms) await applyRenewal(tx, row, terms);
  return null;
}

// After-commit work that makes the card that paid the invoice the default one.
function adoptCardOf(deps, { row, invoice, stripeSubscription }) {
  return () => adoptPayingCardQuietly(deps.stripe, { invoice, stripeSubscription, trainerId: row.trainerId }, deps.logger);
}

// Paid invoice of a subscription the row holds: applied with the subscription Stripe holds now.
async function settleHeldInvoice(deps, event, { row, invoice }) {
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(row.stripeSubscriptionId));
  return commitEvent(deps, event, async (tx) => {
    await applyPaidInvoice(tx, deps, { row, invoice, stripeSubscription });
    return adoptCardOf(deps, { row, invoice, stripeSubscription });
  });
}

// Whether the invoice is the first one of the checkout the row has open: same trainer, a new subscription, not older than the checkout.
function isInvoiceOfOpenCheckout(row, invoice) {
  if (!row.stripeCheckoutSessionId || invoiceTrainerId(invoice) !== row.trainerId) return false;
  return invoice.billing_reason === STRIPE_BILLING_REASONS.CREATE && invoice.created >= toUnix(row.checkoutPendingSince);
}

// Leaves the event of a paid invoice unrecorded, so Stripe delivers it again once its checkout is linked.
function throwInvoiceNotReady() {
  throw eventNotReady('The checkout of this invoice is not linked yet.');
}

// Links the open checkout of the row from its first paid invoice, delivered before checkout.session.completed; retried while it cannot be linked.
async function linkCheckoutOfInvoice(deps, event, { row, invoice }) {
  if (!isInvoiceOfOpenCheckout(row, invoice)) throwInvoiceNotReady();
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(invoiceSubscriptionId(invoice)));
  if (stripeSubscription.status === STRIPE_SUBSCRIPTION_STATUSES.INCOMPLETE) throwInvoiceNotReady();
  const session = { id: row.stripeCheckoutSessionId, customer: invoice.customer };
  return commitEvent(deps, event, async (tx) => {
    const isLinked = await linkPaidCheckout(tx, deps, event, { row, session, stripeSubscription, invoice, onReleased: throwInvoiceNotReady });
    return isLinked ? adoptCardOf(deps, { row, invoice, stripeSubscription }) : null;
  });
}

// Row that holds the subscription, or null.
function findRowOfSubscription(prisma, stripeSubscriptionId) {
  return prisma.platformSubscription.findUnique({ where: { stripeSubscriptionId } });
}

// Paid invoice of a subscription no row held: links the open checkout of its customer, is applied when a delivery linked it meanwhile, reported otherwise.
async function settleUnheldInvoice(deps, event, invoice) {
  const customerId = idOf(invoice.customer);
  const pendingCheckout = customerId
    ? await deps.prisma.platformSubscription.findFirst({ where: { stripeCustomerId: customerId, checkoutPendingSince: { not: null } } })
    : null;
  if (pendingCheckout) return linkCheckoutOfInvoice(deps, event, { row: pendingCheckout, invoice });
  const linkedRow = await findRowOfSubscription(deps.prisma, invoiceSubscriptionId(invoice));
  if (linkedRow) return settleHeldInvoice(deps, event, { row: linkedRow, invoice });
  reportOrphan(deps, event, { invoiceId: invoice.id, customerId });
  return commitEvent(deps, event);
}

// invoice.paid: records the payment of the invoice Stripe holds now and applies the checkout, period, renewal or upgrade it pays; its card then becomes the default.
async function handleInvoicePaid(deps, event) {
  const invoice = await callStripe(() => deps.stripe.invoices.retrieve(event.data.object.id, WITH_INVOICE_PAYMENTS));
  const subscriptionId = invoiceSubscriptionId(invoice);
  if (!isChargedInvoice(invoice) || !subscriptionId) return commitEvent(deps, event);
  const row = await findRowOfSubscription(deps.prisma, subscriptionId);
  return row ? settleHeldInvoice(deps, event, { row, invoice }) : settleUnheldInvoice(deps, event, invoice);
}

// Records the unpaid renewal and puts the plan PAST_DUE, keeping the first pastDueSince of the episode (the job sends the email).
async function markPastDue(tx, deps, { row, invoice }) {
  await recordOverdueInvoice(tx, row, invoice, { tier: row.tier, billingCycle: row.billingCycle });
  await tx.platformSubscription.updateMany({
    where: { id: row.id, stripeSubscriptionId: row.stripeSubscriptionId, pastDueSince: null },
    data: { status: PLATFORM_SUBSCRIPTION_STATUSES.PAST_DUE, pastDueSince: deps.now },
  });
  return null;
}

// invoice.payment_failed: an invoice still unpaid at Stripe puts its plan PAST_DUE; an upgrade invoice only keeps the upgrade pending.
async function handlePaymentFailed(deps, event) {
  const invoice = await callStripe(() => deps.stripe.invoices.retrieve(event.data.object.id, WITH_INVOICE_PAYMENTS));
  const subscriptionId = invoiceSubscriptionId(invoice);
  const ignored = invoice.status === STRIPE_INVOICE_STATUSES.PAID || invoice.billing_reason === STRIPE_BILLING_REASONS.UPDATE || !subscriptionId;
  const row = ignored ? null : await deps.prisma.platformSubscription.findUnique({ where: { stripeSubscriptionId: subscriptionId } });
  if (!row) return commitEvent(deps, event);
  return commitEvent(deps, event, (tx) => markPastDue(tx, deps, { row, invoice }));
}

// Whether the row waits for an upgrade invoice Stripe dropped: no pending update left and Stripe still bills another tier.
function isPendingUpgradeDropped(row, stripeSubscription) {
  if (stripeSubscription.pending_update || !row.stripePendingInvoiceId || !row.pendingTier) return false;
  const terms = readSubscriptionTerms(stripeSubscription);
  return Boolean(terms) && terms.tier !== row.pendingTier;
}

// Clears the dropped upgrade from the row (only while it still waits for that invoice), then voids the invoice so it can no longer be paid.
async function clearDroppedUpgrade(tx, deps, row, extraData = {}) {
  await tx.platformSubscription.updateMany({
    where: { id: row.id, stripeSubscriptionId: row.stripeSubscriptionId, stripePendingInvoiceId: row.stripePendingInvoiceId },
    data: { ...extraData, ...NO_PENDING_CHANGE },
  });
  return () => voidPendingInvoiceQuietly(deps.stripe, row, deps.logger);
}

// customer.subscription.updated: syncs the scheduled cancellation and drops an upgrade whose pending update expired unpaid.
async function handleSubscriptionUpdated(deps, event) {
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(event.data.object.id));
  const row = await deps.prisma.platformSubscription.findUnique({ where: { stripeSubscriptionId: stripeSubscription.id } });
  if (!row) return commitEvent(deps, event);
  const data = { cancelAtPeriodEnd: Boolean(stripeSubscription.cancel_at_period_end) };
  if (isPendingUpgradeDropped(row, stripeSubscription)) return commitEvent(deps, event, (tx) => clearDroppedUpgrade(tx, deps, row, data));
  return commitEvent(deps, event, async (tx) => {
    await tx.platformSubscription.updateMany({ where: { id: row.id, stripeSubscriptionId: stripeSubscription.id }, data });
    return null;
  });
}

// customer.subscription.pending_update_expired: the upgrade invoice was not paid in time; the tier stays and the pending upgrade goes (a pending downgrade stays).
async function handlePendingUpdateExpired(deps, event) {
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(event.data.object.id));
  const row = await deps.prisma.platformSubscription.findUnique({ where: { stripeSubscriptionId: stripeSubscription.id } });
  if (!row || !isPendingUpgradeDropped(row, stripeSubscription)) return commitEvent(deps, event);
  return commitEvent(deps, event, (tx) => clearDroppedUpgrade(tx, deps, row));
}

// Whether the beta is over, so a BETA trainer whose bought plan ended falls to FREE.
function isBetaOver(now) {
  const { betaEndsAt } = getBillingSettings();
  return Boolean(betaEndsAt) && now.getTime() >= betaEndsAt.getTime();
}

// Ends the plan of a deleted subscription: FREE with no founder offer left once a subscription was paid, or BETA unlinked while the beta runs; answers the email to send.
async function endDeletedSubscription(tx, deps, row) {
  const stillHolds = { stripeSubscriptionId: row.stripeSubscriptionId };
  if (row.tier === PLATFORM_PLAN_TIERS.BETA && !isBetaOver(deps.now)) {
    await tx.platformSubscription.updateMany({ where: { id: row.id, tier: PLATFORM_PLAN_TIERS.BETA, ...stillHolds }, data: NO_BOUGHT_PLAN });
    return null;
  }
  const downgraded = await downgradeSubscriptionToFree(tx, row, { releaseBillingLink: true, onlyIf: stillHolds });
  if (!downgraded) return null;
  return () =>
    notifyOnce(deps.prisma, deps, row, {
      event: PLATFORM_BILLING_EVENTS.PLAN_DOWNGRADED,
      reference: `stripe-subscription:${row.stripeSubscriptionId}`,
      send: (recipient) => deps.emailHandler.sendPlatformPlanDowngradedEmail(recipient),
    });
}

// customer.subscription.deleted: the cancelled period ended or Stripe gave up on the retries; the row that holds it falls to FREE and its unpaid invoices are voided.
async function handleSubscriptionDeleted(deps, event) {
  const stripeSubscription = await callStripe(() => deps.stripe.subscriptions.retrieve(event.data.object.id));
  if (stripeSubscription.status !== STRIPE_SUBSCRIPTION_STATUSES.CANCELED) return commitEvent(deps, event);
  const row = await deps.prisma.platformSubscription.findUnique({ where: { stripeSubscriptionId: stripeSubscription.id }, include: WITH_RECIPIENT });
  return commitEvent(deps, event, async (tx) => {
    const sendDowngradeEmail = row ? await endDeletedSubscription(tx, deps, row) : null;
    return async () => {
      await voidUnpaidInvoicesQuietly(deps.prisma, deps.stripe, stripeSubscription.id, deps.logger);
      if (sendDowngradeEmail) await sendDowngradeEmail();
    };
  });
}

// Takes away what a refunded or disputed payment paid for: an upgrade is undone, a payment of the current period ends the plan.
async function revokePayment(tx, deps, payment) {
  const upgrade = await undoRefundedUpgrade(tx, payment, deps.logger);
  if (upgrade.matched) return upgrade.undone ? () => repriceAfterUpgradeUndone(deps.stripe, upgrade.undone, deps.logger) : null;
  const { revoked, stripeSubscriptionId } = await revokeCurrentPeriod(tx, payment, deps.logger);
  return revoked ? () => cancelStripeSubscriptionQuietly(deps.stripe, stripeSubscriptionId, deps.logger) : null;
}

// Marks the payment REFUNDED once (a payment already refunded, e.g. by the guarantee, changes nothing), then revokes what it paid for.
async function refundPayment(tx, deps, payment) {
  const { count } = await tx.platformSubscriptionPayment.updateMany({
    where: { id: payment.id, status: { not: ASAAS_PAYMENT_STATUSES.REFUNDED } },
    data: { status: ASAAS_PAYMENT_STATUSES.REFUNDED },
  });
  if (count === 0) return null;
  return revokePayment(tx, deps, payment);
}

// Stored payment of a Stripe payment intent, or null.
function findPaymentOfIntent(prisma, paymentIntentId) {
  if (!paymentIntentId) return null;
  return prisma.platformSubscriptionPayment.findFirst({ where: { stripePaymentIntentId: paymentIntentId } });
}

// charge.refunded: a fully refunded charge (in the Dashboard, or the guarantee) takes away what its payment paid for.
async function handleChargeRefunded(deps, event) {
  const charge = await callStripe(() => deps.stripe.charges.retrieve(event.data.object.id));
  if (!charge.refunded) return commitEvent(deps, event);
  const payment = await findPaymentOfIntent(deps.prisma, idOf(charge.payment_intent));
  if (!payment) reportOrphan(deps, event, { chargeId: charge.id, paymentIntentId: idOf(charge.payment_intent) });
  if (!payment || payment.status === ASAAS_PAYMENT_STATUSES.REFUNDED) return commitEvent(deps, event);
  return commitEvent(deps, event, (tx) => refundPayment(tx, deps, payment));
}

// refund.failed: the bank returned a refund, so its payment counts as paid again and the team is alerted; the plan is not given back.
async function handleRefundFailed(deps, event) {
  const returned = await readReturnedRefund(deps.stripe, event.data.object.id);
  if (!returned) return commitEvent(deps, event);
  const payment = await findPaymentOfIntent(deps.prisma, idOf(returned.charge.payment_intent));
  return commitEvent(deps, event, async (tx) => {
    if (payment) await restoreReturnedPayment(tx, payment);
    return async () => reportReturnedRefund(deps, { stripeEventId: event.id, ...returned, payment });
  });
}

// charge.dispute.created: a disputed payment takes away what it paid for at once (the payment stays as it is while the dispute runs).
async function handleDisputeCreated(deps, event) {
  const chargeId = idOf(event.data.object.charge);
  const charge = chargeId ? await callStripe(() => deps.stripe.charges.retrieve(chargeId)) : null;
  const payment = await findPaymentOfIntent(deps.prisma, idOf(charge?.payment_intent));
  if (!payment) {
    reportOrphan(deps, event, { chargeId, paymentIntentId: idOf(charge?.payment_intent) });
    return commitEvent(deps, event);
  }
  return commitEvent(deps, event, (tx) => revokePayment(tx, deps, payment));
}

const HANDLERS = Object.freeze({
  [STRIPE_EVENT_TYPES.CHECKOUT_COMPLETED]: handleCheckoutCompleted,
  [STRIPE_EVENT_TYPES.CHECKOUT_EXPIRED]: handleCheckoutExpired,
  [STRIPE_EVENT_TYPES.INVOICE_PAID]: handleInvoicePaid,
  [STRIPE_EVENT_TYPES.INVOICE_PAYMENT_FAILED]: handlePaymentFailed,
  [STRIPE_EVENT_TYPES.SUBSCRIPTION_UPDATED]: handleSubscriptionUpdated,
  [STRIPE_EVENT_TYPES.SUBSCRIPTION_DELETED]: handleSubscriptionDeleted,
  [STRIPE_EVENT_TYPES.SUBSCRIPTION_PENDING_UPDATE_EXPIRED]: handlePendingUpdateExpired,
  [STRIPE_EVENT_TYPES.CHARGE_REFUNDED]: handleChargeRefunded,
  [STRIPE_EVENT_TYPES.REFUND_FAILED]: handleRefundFailed,
  [STRIPE_EVENT_TYPES.DISPUTE_CREATED]: handleDisputeCreated,
});

/**
 * Processes one verified Stripe event of the platform subscription, at most once.
 * @param {object} prisma
 * @param {object} event - the event, already verified against the webhook secret
 * @param {{ stripe: object, emailHandler: object, logger: object, rollbar?: object | null }} dependencies - rollbar is null when it is not configured
 * @returns {Promise<{ handled: boolean }>} handled false for a replayed event or a type the platform does not use;
 *   throws (nothing recorded) when Stripe cannot be read or the row is not ready, so Stripe retries
 */
export async function handleStripeEvent(prisma, event, { stripe, emailHandler, logger, rollbar = null }) {
  const handler = HANDLERS[event?.type];
  if (!handler || (await isProcessed(prisma, event.id))) return { handled: false };
  await handler({ prisma, stripe, emailHandler, logger, rollbar, now: new Date() }, event);
  return { handled: true };
}
