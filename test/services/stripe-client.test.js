import { describe, it, expect } from 'vitest';
import Stripe from 'stripe';

import { createStripeClient, stripeFailure } from '../../src/billing/stripe-client.js';
import { assertStripeWebhookSecretConfigured } from '../../src/helpers/stripe-webhook-helpers.js';
import { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET } from '../helpers/stripe-billing-fixtures.js';

const PRODUCTION = 'production';
const STAGING = 'staging';
const DEVELOPMENT = 'development';

// Builds the slice of the app config the Stripe helpers read.
function stripeConfig(env, stripe) {
  return { env, stripe };
}

describe('createStripeClient', () => {
  it('should build a Stripe SDK client when the secret key is set', () => {
    const client = createStripeClient(stripeConfig(PRODUCTION, { secretKey: STRIPE_SECRET_KEY, webhookSecret: STRIPE_WEBHOOK_SECRET }));

    expect(client).toBeInstanceOf(Stripe);
    expect(typeof client.checkout.sessions.create).toBe('function');
  });

  it('should answer null when no secret key is set, so billing stays unavailable', () => {
    expect(createStripeClient(stripeConfig(PRODUCTION, { secretKey: undefined, webhookSecret: undefined }))).toBeNull();
  });

  it('should answer null when the stripe config block is missing altogether', () => {
    expect(createStripeClient({ env: PRODUCTION })).toBeNull();
  });
});

describe('stripeFailure', () => {
  it('should keep type, code, param, status and request id of the Stripe error as cause, without its message', () => {
    const error = new Stripe.errors.StripeInvalidRequestError({
      message: `Invalid API Key provided: ${STRIPE_SECRET_KEY}`,
      code: 'parameter_unknown',
      param: 'payment_method_types',
      statusCode: 400,
      requestId: 'req_unit_1',
    });

    expect(stripeFailure(error).cause).toEqual({
      type: 'StripeInvalidRequestError',
      code: 'parameter_unknown',
      param: 'payment_method_types',
      statusCode: 400,
      requestId: 'req_unit_1',
    });
  });

  it('should fill the cause with nulls when there is no Stripe error behind the failure', () => {
    expect(stripeFailure(null).cause).toEqual({ type: null, code: null, param: null, statusCode: null, requestId: null });
  });
});

describe('assertStripeWebhookSecretConfigured (boot guard)', () => {
  it.each([PRODUCTION, STAGING])('should refuse to boot in %s with STRIPE_SECRET_KEY but no STRIPE_WEBHOOK_SECRET', (env) => {
    expect(() => assertStripeWebhookSecretConfigured(stripeConfig(env, { secretKey: STRIPE_SECRET_KEY, webhookSecret: undefined }))).toThrow(
      /STRIPE_WEBHOOK_SECRET/,
    );
  });

  it.each([PRODUCTION, STAGING])('should refuse to boot in %s with an empty webhook secret', (env) => {
    expect(() => assertStripeWebhookSecretConfigured(stripeConfig(env, { secretKey: STRIPE_SECRET_KEY, webhookSecret: '' }))).toThrow(
      /STRIPE_WEBHOOK_SECRET/,
    );
  });

  it('should boot in production with both keys set', () => {
    expect(() =>
      assertStripeWebhookSecretConfigured(stripeConfig(PRODUCTION, { secretKey: STRIPE_SECRET_KEY, webhookSecret: STRIPE_WEBHOOK_SECRET })),
    ).not.toThrow();
  });

  it('should boot in production with both keys unset (billing behaves as off)', () => {
    expect(() => assertStripeWebhookSecretConfigured(stripeConfig(PRODUCTION, { secretKey: undefined, webhookSecret: undefined }))).not.toThrow();
  });

  it('should not block a local development box that has only a sandbox secret key, like the Asaas guard', () => {
    expect(() => assertStripeWebhookSecretConfigured(stripeConfig(DEVELOPMENT, { secretKey: STRIPE_SECRET_KEY, webhookSecret: undefined }))).not.toThrow();
  });

  it('should never put the secret key in the boot error', () => {
    let message = '';
    try {
      assertStripeWebhookSecretConfigured(stripeConfig(PRODUCTION, { secretKey: STRIPE_SECRET_KEY, webhookSecret: undefined }));
    } catch (error) {
      message = error.message;
    }

    expect(message).not.toContain(STRIPE_SECRET_KEY);
  });
});
