/**
 * Asaas Webhook Route (retired)
 *
 * POST /webhooks/asaas — no user auth. Billing moved to Stripe (/webhooks/stripe); the endpoint stays so Asaas deliveries
 * still configured at Asaas get a 200 and stop retrying. Nothing is read, verified or written.
 */

import { webhookSchema } from '../schemas/asaas-webhook-route.schema.js';

// Registers POST /webhooks/asaas as a no-op that acknowledges every delivery.
export async function asaasWebhookRoutes(fastify) {
  fastify.post('/webhooks/asaas', { schema: webhookSchema }, async (request, reply) => {
    request.log.info({ event: request.body?.event }, '[asaas-webhook] delivery acknowledged and ignored: billing runs on Stripe');
    return reply.send({ received: true });
  });
}
