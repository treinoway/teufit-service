import { describe, it, expect, vi } from 'vitest';
import * as asaasClient from '../../src/billing/asaas-client.js';
import { ASAAS_BILLING_TYPES, ASAAS_CYCLES } from '../../src/constants/platform-plan.js';
import { ASAAS_CONFIG, FOUNDER_PRICES, VALID_CPF } from '../helpers/platform-billing-fixtures.js';

const SANDBOX_BASE = 'https://api-sandbox.asaas.com/v3';
const SUBSCRIPTION_ID = 'sub_client_1';
const PAYMENT_ID = 'pay_client_1';
const CUSTOMER_ID = 'cus_client_1';
const DUE_DATE = '2027-03-17';

// Builds a fetch stand-in that answers 200 with the given JSON body.
function makeFetch(body) {
  return vi.fn().mockResolvedValue({ ok: true, status: 200, json: vi.fn().mockResolvedValue(body) });
}

// Reads the URL, method and parsed JSON body of the only request sent through the fetch stand-in.
function sentRequest(fetchMock) {
  const [url, options] = fetchMock.mock.calls[0];
  return { url, method: options.method, body: options.body ? JSON.parse(options.body) : undefined };
}

describe('asaas-client billing calls', () => {
  describe('listSubscriptionPayments', () => {
    it('should GET the payments of the subscription', async () => {
      const fetchMock = makeFetch({ data: [] });

      await asaasClient.listSubscriptionPayments(fetchMock, ASAAS_CONFIG, SUBSCRIPTION_ID);

      expect(sentRequest(fetchMock)).toMatchObject({
        method: 'GET',
        url: `${SANDBOX_BASE}/subscriptions/${SUBSCRIPTION_ID}/payments`,
      });
    });

    it('should return the Asaas answer', async () => {
      const answer = { data: [{ id: PAYMENT_ID, invoiceUrl: 'https://sandbox.asaas.com/i/1' }] };

      const result = await asaasClient.listSubscriptionPayments(makeFetch(answer), ASAAS_CONFIG, SUBSCRIPTION_ID);

      expect(result).toEqual(answer);
    });
  });

  describe('getPaymentPixQrCode', () => {
    it('should GET the Pix QR code of the payment', async () => {
      const fetchMock = makeFetch({ encodedImage: 'QR', payload: 'COPY-PASTE' });

      await asaasClient.getPaymentPixQrCode(fetchMock, ASAAS_CONFIG, PAYMENT_ID);

      expect(sentRequest(fetchMock)).toMatchObject({
        method: 'GET',
        url: `${SANDBOX_BASE}/payments/${PAYMENT_ID}/pixQrCode`,
      });
    });

    it('should return the encoded image and the copy-and-paste payload', async () => {
      const answer = { encodedImage: 'QR', payload: 'COPY-PASTE', expirationDate: '2027-03-18 23:59:59' };

      const result = await asaasClient.getPaymentPixQrCode(makeFetch(answer), ASAAS_CONFIG, PAYMENT_ID);

      expect(result).toEqual(answer);
    });
  });

  describe('createPayment', () => {
    it('should POST a one-off charge', async () => {
      const fetchMock = makeFetch({ id: PAYMENT_ID });
      const charge = {
        customer: CUSTOMER_ID,
        billingType: ASAAS_BILLING_TYPES.PIX,
        value: 25,
        dueDate: DUE_DATE,
        description: 'Upgrade',
        externalReference: 'reference',
      };

      await asaasClient.createPayment(fetchMock, ASAAS_CONFIG, charge);

      expect(sentRequest(fetchMock)).toMatchObject({ method: 'POST', url: `${SANDBOX_BASE}/payments`, body: charge });
    });
  });

  describe('updateCustomer', () => {
    it('should send the cpfCnpj to an existing customer', async () => {
      const fetchMock = makeFetch({ id: CUSTOMER_ID });

      await asaasClient.updateCustomer(fetchMock, ASAAS_CONFIG, CUSTOMER_ID, { cpfCnpj: VALID_CPF });

      const request = sentRequest(fetchMock);
      expect(request.url).toBe(`${SANDBOX_BASE}/customers/${CUSTOMER_ID}`);
      expect(request.body).toEqual({ cpfCnpj: VALID_CPF });
    });
  });

  describe('createSubscription', () => {
    it('should send the founder price as the value with the cycle and no discount object', async () => {
      const fetchMock = makeFetch({ id: SUBSCRIPTION_ID });

      await asaasClient.createSubscription(fetchMock, ASAAS_CONFIG, {
        customer: CUSTOMER_ID,
        billingType: ASAAS_BILLING_TYPES.PIX,
        value: FOUNDER_PRICES.PRO.yearly,
        nextDueDate: DUE_DATE,
        cycle: ASAAS_CYCLES.YEARLY,
        description: 'Teufit PRO',
        externalReference: 'reference',
      });

      const { body } = sentRequest(fetchMock);
      expect(body).toMatchObject({ value: FOUNDER_PRICES.PRO.yearly, cycle: ASAAS_CYCLES.YEARLY, nextDueDate: DUE_DATE });
      expect(body).not.toHaveProperty('discount');
    });
  });
});
