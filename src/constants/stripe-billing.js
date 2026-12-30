// Stripe webhook events the platform subscription handles; any other signed event is answered 200 and ignored.
export const STRIPE_EVENT_TYPES = Object.freeze({
  CHECKOUT_COMPLETED: 'checkout.session.completed',
  CHECKOUT_EXPIRED: 'checkout.session.expired',
  INVOICE_PAID: 'invoice.paid',
  INVOICE_PAYMENT_FAILED: 'invoice.payment_failed',
  SUBSCRIPTION_UPDATED: 'customer.subscription.updated',
  SUBSCRIPTION_DELETED: 'customer.subscription.deleted',
  SUBSCRIPTION_PENDING_UPDATE_EXPIRED: 'customer.subscription.pending_update_expired',
  CHARGE_REFUNDED: 'charge.refunded',
  REFUND_FAILED: 'refund.failed',
  DISPUTE_CREATED: 'charge.dispute.created',
});

// Stripe subscription statuses the service reads.
export const STRIPE_SUBSCRIPTION_STATUSES = Object.freeze({
  ACTIVE: 'active',
  TRIALING: 'trialing',
  INCOMPLETE: 'incomplete',
  PAST_DUE: 'past_due',
  CANCELED: 'canceled',
});

// Stripe statuses of a subscription that is running.
export const LIVE_STRIPE_SUBSCRIPTION_STATUSES = Object.freeze([STRIPE_SUBSCRIPTION_STATUSES.ACTIVE, STRIPE_SUBSCRIPTION_STATUSES.TRIALING]);

// Stripe Checkout Session statuses.
export const STRIPE_SESSION_STATUSES = Object.freeze({
  OPEN: 'open',
  COMPLETE: 'complete',
  EXPIRED: 'expired',
});

// Stripe invoice statuses the service reads.
export const STRIPE_INVOICE_STATUSES = Object.freeze({
  OPEN: 'open',
  PAID: 'paid',
  VOID: 'void',
});

// Stripe statuses of a refund whose money did not reach the customer.
export const STRIPE_REFUND_STATUSES = Object.freeze({
  FAILED: 'failed',
  CANCELED: 'canceled',
});

// Statuses of an InvoicePayment entry (one payment attempt of an invoice) the service reads.
export const STRIPE_INVOICE_PAYMENT_STATUSES = Object.freeze({
  PAID: 'paid',
});

// Types of the payment an InvoicePayment entry points to.
export const STRIPE_PAYMENT_TYPES = Object.freeze({
  PAYMENT_INTENT: 'payment_intent',
});

// Why Stripe created an invoice; a subscription update invoice is the proration charge of an upgrade.
export const STRIPE_BILLING_REASONS = Object.freeze({
  CREATE: 'subscription_create',
  CYCLE: 'subscription_cycle',
  UPDATE: 'subscription_update',
});

// Proration behaviours of a subscription price switch: an upgrade is charged now, a downgrade bills from the next invoice.
export const STRIPE_PRORATION = Object.freeze({
  ALWAYS_INVOICE: 'always_invoice',
  NONE: 'none',
});

// Payment behaviour of an upgrade: the new price only applies once its proration invoice is paid.
export const STRIPE_PENDING_IF_INCOMPLETE = 'pending_if_incomplete';

// Stripe price intervals of the billing cycles.
export const STRIPE_INTERVALS = Object.freeze({
  MONTHLY: 'month',
  YEARLY: 'year',
});

// Currency of every Teufit price.
export const STRIPE_CURRENCY = 'brl';

// Only payment method sold: card (no Pix, no boleto).
export const STRIPE_PAYMENT_METHOD_TYPES = Object.freeze(['card']);

// Mode of the Checkout Session of a plan.
export const STRIPE_CHECKOUT_MODE = 'subscription';

// Error code Stripe answers for an object it does not know.
export const STRIPE_RESOURCE_MISSING = 'resource_missing';

// Web paths the trainer comes back to from Stripe-hosted pages.
export const STRIPE_RETURN_PATHS = Object.freeze({
  CHECKOUT_SUCCESS: '/assinatura?checkout=success',
  CHECKOUT_CANCEL: '/assinatura?checkout=cancel',
  PORTAL: '/assinatura',
});

// Metadata that marks the Billing Portal configuration created by `npm run stripe:sync`.
export const STRIPE_PORTAL_CONFIGURATION_MARKER = Object.freeze({ app: 'teufit' });

// Header carrying the signature of a Stripe webhook.
export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';

// Prisma error code of a unique constraint violation (an event already recorded).
export const UNIQUE_VIOLATION_CODE = 'P2002';

export const STRIPE_ERRORS = Object.freeze({
  API_FAILED: {
    code: 'STRIPE_API_ERROR',
    messageCode: 'platformPlan.checkoutFailed',
    status: 502,
  },
  INVALID_SIGNATURE: {
    code: 'WEBHOOK_INVALID_SIGNATURE',
    messageCode: 'webhook.invalidSecret',
    status: 400,
  },
  EVENT_NOT_READY: {
    code: 'STRIPE_EVENT_NOT_READY',
    messageCode: 'internal.serverError',
    status: 503,
  },
});
