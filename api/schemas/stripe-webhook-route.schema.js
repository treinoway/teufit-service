/**
 * Stripe Webhook Route Schema
 *
 * The body is not validated here: it stays the raw bytes Stripe signed, and the Stripe-Signature header is verified
 * against them before anything is read.
 */

import { errorResponseSchema } from './error-response.schema.js';

export const stripeWebhookSchema = {
  tags: ['Webhooks'],
  summary: 'Stripe webhook receiver',
  description:
    'Receives the events of the trainer platform subscription from Stripe: checkout.session.completed|expired, invoice.paid|payment_failed, ' +
    'customer.subscription.updated|deleted|pending_update_expired, charge.refunded, refund.failed and charge.dispute.created. Requires a valid `Stripe-Signature` header over the raw ' +
    'body (400 webhook.invalidSecret otherwise). Each event is applied once; any other verified event answers 200 and is ignored. ' +
    'A non-2xx answer makes Stripe deliver the event again.',
  headers: {
    type: 'object',
    properties: {
      'stripe-signature': { type: 'string', description: 'Signature Stripe computes over the raw body with the endpoint secret' },
    },
  },
  response: {
    200: {
      type: 'object',
      properties: {
        received: { type: 'boolean' },
      },
    },
    400: errorResponseSchema,
    500: errorResponseSchema,
    502: errorResponseSchema,
    503: errorResponseSchema,
  },
};
