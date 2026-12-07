import { describe, it, expect, vi } from 'vitest';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { AppError } from '../../src/errors/app-error.js';
import { ASAAS_CONFIG } from '../helpers/platform-billing-fixtures.js';

const SANDBOX_BASE = 'https://api-sandbox.asaas.com/v3';
const PRODUCTION_BASE = 'https://api.asaas.com/v3';
const PAYMENT_ID = 'pay_client_get_1';
const ASAAS_BAD_REQUEST = 400;
const ASAAS_NOT_FOUND = 404;
const BAD_GATEWAY = 502;
const REFUNDED_PAYMENT = Object.freeze({ id: PAYMENT_ID, status: 'REFUNDED', value: 149.9, subscription: 'sub_client_get_1' });

// Builds a fetch stand-in that answers the given status with the given JSON body.
function makeFetch(body, status = 200) {
  return vi.fn().mockResolvedValue({ ok: status < ASAAS_BAD_REQUEST, status, json: vi.fn().mockResolvedValue(body) });
}

// Reads the URL, method, headers and body of the only request sent through the fetch stand-in.
function sentRequest(fetchMock) {
  const [url, options] = fetchMock.mock.calls[0];
  return { url, method: options.method, headers: options.headers, body: options.body };
}

// Calls getPayment and answers what it threw, or undefined.
function thrownBy(fetchMock) {
  return Promise.resolve()
    .then(() => asaasClient.getPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID))
    .then(() => undefined, (thrown) => thrown);
}

describe('asaas-client getPayment (read back a payment whose refund call failed)', () => {
  it('should GET the payment by its id, once, without a body', async () => {
    const fetchMock = makeFetch(REFUNDED_PAYMENT);

    await asaasClient.getPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentRequest(fetchMock)).toMatchObject({ method: 'GET', url: `${SANDBOX_BASE}/payments/${PAYMENT_ID}`, body: undefined });
  });

  it('should authenticate with the configured API key like the other calls', async () => {
    const fetchMock = makeFetch(REFUNDED_PAYMENT);

    await asaasClient.getPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

    expect(sentRequest(fetchMock).headers).toMatchObject({ access_token: ASAAS_CONFIG.apiKey });
  });

  it('should use the production base URL for the production environment', async () => {
    const fetchMock = makeFetch(REFUNDED_PAYMENT);

    await asaasClient.getPayment(fetchMock, { ...ASAAS_CONFIG, env: 'production' }, PAYMENT_ID);

    expect(sentRequest(fetchMock).url).toBe(`${PRODUCTION_BASE}/payments/${PAYMENT_ID}`);
  });

  it('should return the parsed Asaas payment, status included', async () => {
    const result = await asaasClient.getPayment(makeFetch(REFUNDED_PAYMENT), ASAAS_CONFIG, PAYMENT_ID);

    expect(result).toEqual(REFUNDED_PAYMENT);
  });

  it('should throw the 502 AppError of the client when Asaas answers an error status', async () => {
    const error = await thrownBy(makeFetch({ errors: [{ code: 'not_found' }] }, ASAAS_NOT_FOUND));

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ httpStatus: BAD_GATEWAY, error: 'ASAAS_API_ERROR', details: { asaasStatus: ASAAS_NOT_FOUND } });
  });

  it('should throw the 502 AppError of the client when Asaas cannot be reached', async () => {
    const error = await thrownBy(vi.fn().mockRejectedValue(new TypeError('fetch failed')));

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ httpStatus: BAD_GATEWAY, error: 'ASAAS_API_ERROR' });
  });
});
