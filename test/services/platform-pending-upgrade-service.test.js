import { inspect } from 'node:util';
import { describe, it, expect, beforeEach } from 'vitest';

import { getPendingUpgradePayment } from '../../src/services/platform-pending-upgrade-service.js';
import { createLogger } from '../helpers/platform-billing-fixtures.js';
import { createStripeFake, hostedInvoiceUrlOf, stripeApiError } from '../helpers/stripe-billing-fixtures.js';

const TRAINER_ID = 'trainer-pending';
const SUBSCRIPTION_ID = 'sub_pending';
const INVOICE_ID = 'in_pending';
const EXPIRES_AT_UNIX = 1798652609;
const EXPIRES_AT_ISO = new Date(EXPIRES_AT_UNIX * 1000).toISOString();
const PENDING_UPGRADE_NOT_READ = 'platform_billing.pending_upgrade_not_read';
const STRIPE_MESSAGE = 'Stripe detail that must stay out of the logs';
const ROW = Object.freeze({ trainerId: TRAINER_ID, stripeSubscriptionId: SUBSCRIPTION_ID, stripePendingInvoiceId: INVOICE_ID });
const OPEN_INVOICE = Object.freeze({ id: INVOICE_ID, status: 'open', amount_due: 6000, amount_remaining: 6000, hosted_invoice_url: hostedInvoiceUrlOf(INVOICE_ID) });
const PENDING_UPDATE = Object.freeze({ expires_at: EXPIRES_AT_UNIX, subscription_items: [] });

describe('getPendingUpgradePayment', () => {
  let stripe;
  let logger;

  const answer = ({ invoice = OPEN_INVOICE, pendingUpdate = PENDING_UPDATE } = {}) =>
    stripe.subscriptions.retrieve.mockResolvedValue({ id: SUBSCRIPTION_ID, object: 'subscription', latest_invoice: invoice, pending_update: pendingUpdate });
  const read = () => getPendingUpgradePayment(stripe, ROW, logger);

  beforeEach(() => {
    stripe = createStripeFake();
    logger = createLogger();
  });

  it('should answer the amount in BRL, the hosted page and the expiry of the open invoice', async () => {
    answer();

    await expect(read()).resolves.toEqual({ amount: 60, invoiceUrl: hostedInvoiceUrlOf(INVOICE_ID), expiresAt: EXPIRES_AT_ISO });
  });

  it('should answer what remains to be paid, not the original amount', async () => {
    answer({ invoice: { ...OPEN_INVOICE, amount_remaining: 4550 } });

    await expect(read()).resolves.toMatchObject({ amount: 45.5 });
  });

  it('should read Stripe in one call with a short timeout and no retries', async () => {
    answer();

    await read();

    expect(stripe.subscriptions.retrieve).toHaveBeenCalledExactlyOnceWith(SUBSCRIPTION_ID, { expand: ['latest_invoice'] }, { timeout: 5000, maxNetworkRetries: 0 });
    expect(stripe.invoices.retrieve).not.toHaveBeenCalled();
  });

  it('should answer invoiceUrl null when the invoice has no hosted page', async () => {
    answer({ invoice: { ...OPEN_INVOICE, hosted_invoice_url: null } });

    await expect(read()).resolves.toMatchObject({ amount: 60, invoiceUrl: null });
  });

  it('should answer expiresAt null when the subscription has no pending update', async () => {
    answer({ pendingUpdate: null });

    await expect(read()).resolves.toMatchObject({ amount: 60, expiresAt: null });
  });

  it.each([
    ['there is no subscription row', null],
    ['the row waits for no invoice', { ...ROW, stripePendingInvoiceId: null }],
    ['the row has no Stripe subscription', { ...ROW, stripeSubscriptionId: null }],
  ])('should answer null without calling Stripe when %s', async (_label, row) => {
    answer();

    await expect(getPendingUpgradePayment(stripe, row, logger)).resolves.toBeNull();

    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });

  it('should answer null, with nothing logged, when there is no Stripe client', async () => {
    await expect(getPendingUpgradePayment(null, ROW, logger)).resolves.toBeNull();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['is another invoice', { ...OPEN_INVOICE, id: 'in_newer' }],
    ['is already paid', { ...OPEN_INVOICE, status: 'paid', amount_remaining: 0 }],
    ['is void', { ...OPEN_INVOICE, status: 'void' }],
    ['does not exist', null],
  ])('should answer null when the latest invoice %s', async (_label, invoice) => {
    answer({ invoice });

    await expect(read()).resolves.toBeNull();

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('should answer null and warn without the Stripe message when Stripe fails', async () => {
    const error = stripeApiError(STRIPE_MESSAGE);
    stripe.subscriptions.retrieve.mockRejectedValue(error);

    await expect(read()).resolves.toBeNull();

    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ event: PENDING_UPGRADE_NOT_READ, errorType: error.type, trainerId: TRAINER_ID }),
      expect.any(String),
    );
    expect(inspect(logger.warn.mock.calls, { depth: null })).not.toContain(STRIPE_MESSAGE);
  });
});
