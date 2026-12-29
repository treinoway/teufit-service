import Stripe from 'stripe';
import { AppError } from '../errors/app-error.js';
import { STRIPE_ERRORS, STRIPE_RESOURCE_MISSING } from '../constants/stripe-billing.js';

const MAX_NETWORK_RETRIES = 2;
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * Builds the Stripe SDK client from the app config; null while STRIPE_SECRET_KEY is unset (billing then behaves as off).
 * @param {{ stripe?: { secretKey?: string } }} appConfig
 * @returns {Stripe | null}
 */
export function createStripeClient(appConfig) {
  const secretKey = appConfig?.stripe?.secretKey;
  if (!secretKey) return null;
  return new Stripe(secretKey, { maxNetworkRetries: MAX_NETWORK_RETRIES, timeout: REQUEST_TIMEOUT_MS });
}

// Whether a Stripe error says the object does not exist (deleted, or never created).
export function isStripeMissing(error) {
  return error?.code === STRIPE_RESOURCE_MISSING;
}

// What of a Stripe error may be kept for the logs: type, code, param, status and request id, never its message (it can quote a key).
function describeStripeError(error) {
  return {
    type: error?.type ?? null,
    code: error?.code ?? null,
    param: error?.param ?? null,
    statusCode: error?.statusCode ?? null,
    requestId: error?.requestId ?? null,
  };
}

// Builds the 502 of a failed Stripe call in the unified error shape, without the Stripe message.
export function stripeFailure(error, definition = STRIPE_ERRORS.API_FAILED) {
  return new AppError({
    httpStatus: definition.status,
    error: definition.code,
    messageCode: definition.messageCode,
    message: 'The payment provider is unavailable right now. Try again shortly.',
    cause: describeStripeError(error),
  });
}

/**
 * Runs a Stripe call, turning any failure into the 502 platformPlan.checkoutFailed (an AppError thrown inside passes through).
 * @param {() => Promise<any>} call
 * @returns {Promise<any>}
 */
export async function callStripe(call) {
  try {
    return await call();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw stripeFailure(error);
  }
}
