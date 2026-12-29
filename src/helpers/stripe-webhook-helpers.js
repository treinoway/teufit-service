const SECRET_REQUIRED_ENVIRONMENTS = new Set(['production', 'staging']);

/**
 * Boot guard: refuses production or staging with STRIPE_SECRET_KEY but no STRIPE_WEBHOOK_SECRET (no event could be verified).
 * @param {{ env: string, stripe?: { secretKey?: string, webhookSecret?: string } }} appConfig
 * @throws {Error} naming the missing variable, never the key
 */
export function assertStripeWebhookSecretConfigured(appConfig) {
  const { secretKey, webhookSecret } = appConfig?.stripe ?? {};
  if (!secretKey) return;
  if (!SECRET_REQUIRED_ENVIRONMENTS.has(appConfig.env)) return;
  if (webhookSecret) return;
  throw new Error(
    `Missing STRIPE_WEBHOOK_SECRET. STRIPE_SECRET_KEY is set in the "${appConfig.env}" environment, so Stripe sends real events ` +
      'to /webhooks/stripe and they must be verified. Set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET together.',
  );
}
