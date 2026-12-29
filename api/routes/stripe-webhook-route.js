/**
 * Stripe Webhook Route
 *
 * POST /webhooks/stripe — no user auth. The Stripe-Signature header is verified against STRIPE_WEBHOOK_SECRET over the raw
 * body, exactly as sent (a JSON re-serialisation would break the signature), so this plugin replaces the JSON parser with a
 * buffer parser for its own route only. A missing or bad signature answers 400; a verified event the platform does not use
 * answers 200; an event that cannot be applied yet answers non-2xx and Stripe delivers it again.
 */

import { prisma } from '../../src/db.js';
import { rollbar } from '../../src/rollbar.js';
import config from '../../config/index.js';
import { AppError } from '../../src/errors/app-error.js';
import { STRIPE_ERRORS, STRIPE_SIGNATURE_HEADER } from '../../src/constants/stripe-billing.js';
import { handleStripeEvent } from '../../src/services/stripe-webhook-service.js';
import emailHandler from '../../src/config/email-handler.js';
import { stripeWebhookSchema } from '../schemas/stripe-webhook-route.schema.js';

const JSON_CONTENT_TYPE = 'application/json';

// Builds the 400 of a delivery whose signature is missing or does not match the raw body.
function invalidSignature() {
  const { status, code, messageCode } = STRIPE_ERRORS.INVALID_SIGNATURE;
  return new AppError({ httpStatus: status, error: code, messageCode, message: 'Invalid or missing Stripe signature.' });
}

// Verifies the signature of the raw body with the webhook secret read now, and answers the event it carries.
function verifyEvent(stripe, request) {
  const signature = request.headers[STRIPE_SIGNATURE_HEADER];
  const webhookSecret = config.stripe?.webhookSecret;
  if (!signature || !webhookSecret || !Buffer.isBuffer(request.body)) throw invalidSignature();
  try {
    return stripe.webhooks.constructEvent(request.body, signature, webhookSecret);
  } catch {
    throw invalidSignature();
  }
}

// Registers POST /webhooks/stripe in its own scope, where application/json bodies stay raw buffers.
export async function stripeWebhookRoutes(fastify) {
  fastify.removeContentTypeParser(JSON_CONTENT_TYPE);
  fastify.addContentTypeParser(JSON_CONTENT_TYPE, { parseAs: 'buffer' }, (request, body, done) => done(null, body));

  fastify.post('/webhooks/stripe', { schema: stripeWebhookSchema }, async (request, reply) => {
    if (!fastify.stripe) throw invalidSignature();
    const event = verifyEvent(fastify.stripe, request);
    await handleStripeEvent(prisma, event, { stripe: fastify.stripe, emailHandler, logger: request.log, rollbar });
    return reply.send({ received: true });
  });
}
