import { describe, it, expect, vi } from 'vitest';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { AppError } from '../../src/errors/app-error.js';
import { ASAAS_CONFIG } from '../helpers/platform-billing-fixtures.js';

const SANDBOX_BASE = 'https://api-sandbox.asaas.com/v3';
const PRODUCTION_BASE = 'https://api.asaas.com/v3';
const PAYMENT_ID = 'pay_client_refund_1';
const ASAAS_BAD_REQUEST = 400;
const BAD_GATEWAY = 502;
const ASAAS_ERROR_BODY = { errors: [{ code: 'invalid_action', description: 'Cobrança não pode ser estornada.' }] };

// Builds a fetch stand-in that answers the given status with the given JSON body.
function makeFetch(body, status = 200) {
  return vi.fn().mockResolvedValue({ ok: status < ASAAS_BAD_REQUEST, status, json: vi.fn().mockResolvedValue(body) });
}

// Reads the URL, method, headers and parsed JSON body of the only request sent through the fetch stand-in.
function sentRequest(fetchMock) {
  const [url, options] = fetchMock.mock.calls[0];
  return { url, method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : undefined };
}

describe('asaas-client refundPayment', () => {
  it('should POST to the refund endpoint of the payment', async () => {
    const fetchMock = makeFetch({ id: PAYMENT_ID, status: 'REFUNDED' });

    await asaasClient.refundPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentRequest(fetchMock)).toMatchObject({ method: 'POST', url: `${SANDBOX_BASE}/payments/${PAYMENT_ID}/refund` });
  });

  it('should authenticate with the configured API key like the other calls', async () => {
    const fetchMock = makeFetch({ id: PAYMENT_ID });

    await asaasClient.refundPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

    expect(sentRequest(fetchMock).headers).toMatchObject({ access_token: ASAAS_CONFIG.apiKey, 'Content-Type': 'application/json' });
  });

  it('should ask for the full refund by sending no partial value', async () => {
    const fetchMock = makeFetch({ id: PAYMENT_ID });

    await asaasClient.refundPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

    expect(sentRequest(fetchMock).body ?? {}).not.toHaveProperty('value');
  });

  it('should use the production base URL for the production environment', async () => {
    const fetchMock = makeFetch({ id: PAYMENT_ID });

    await asaasClient.refundPayment(fetchMock, { ...ASAAS_CONFIG, env: 'production' }, PAYMENT_ID);

    expect(sentRequest(fetchMock).url).toBe(`${PRODUCTION_BASE}/payments/${PAYMENT_ID}/refund`);
  });

  it('should return the Asaas answer', async () => {
    const answer = { id: PAYMENT_ID, status: 'REFUNDED' };

    const result = await asaasClient.refundPayment(makeFetch(answer), ASAAS_CONFIG, PAYMENT_ID);

    expect(result).toEqual(answer);
  });

  it('should throw the 502 AppError of the client when Asaas refuses the refund', async () => {
    const fetchMock = makeFetch(ASAAS_ERROR_BODY, ASAAS_BAD_REQUEST);

    const error = await Promise.resolve()
      .then(() => asaasClient.refundPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID))
      .catch((thrown) => thrown);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ httpStatus: BAD_GATEWAY, error: 'ASAAS_API_ERROR', details: { asaasStatus: ASAAS_BAD_REQUEST } });
  });

  it('should throw the 502 AppError of the client when Asaas cannot be reached', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed'));

    const error = await Promise.resolve()
      .then(() => asaasClient.refundPayment(fetchMock, ASAAS_CONFIG, PAYMENT_ID))
      .catch((thrown) => thrown);

    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ httpStatus: BAD_GATEWAY, error: 'ASAAS_API_ERROR' });
  });
});
