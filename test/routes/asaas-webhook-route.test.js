import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

vi.mock('../../src/db.js', () => ({ prisma: { marker: 'prisma' } }));
vi.mock('../../src/services/asaas-webhook-service.js', () => ({ handleWebhookEvent: vi.fn() }));

import { prisma } from '../../src/db.js';
import config from '../../config/index.js';
import { setupApp } from '../helpers/setup-app.js';
import { handleWebhookEvent } from '../../src/services/asaas-webhook-service.js';
import { ASAAS_WEBHOOK_ERRORS, ASAAS_WEBHOOK_EVENTS } from '../../src/constants/platform-plan.js';

const WEBHOOK_URL = '/webhooks/asaas';
const TOKEN_HEADER = 'asaas-access-token';
const WRONG_TOKEN = 'not-the-webhook-secret';
const EVENT = Object.freeze({
  event: ASAAS_WEBHOOK_EVENTS.PAYMENT_REFUNDED,
  payment: { id: 'pay_route_1', subscription: 'sub_route_1', dueDate: '2027-03-10' },
});

describe('asaas-webhook-route POST /webhooks/asaas', () => {
  let app;

  const post = (payload, headers = { [TOKEN_HEADER]: config.asaas.webhookSecret }) =>
    app.inject({ method: 'POST', url: WEBHOOK_URL, headers, payload });

  beforeAll(async () => {
    app = await setupApp();
    await app.ready();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    handleWebhookEvent.mockResolvedValue(true);
  });

  describe('with the right webhook secret', () => {
    it('should answer 200 received', async () => {
      const res = await post(EVENT);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });
    });

    it('should hand the event to the webhook service with prisma and the request logger', async () => {
      await post(EVENT);

      expect(handleWebhookEvent).toHaveBeenCalledOnce();
      const [prismaArg, eventArg, loggerArg] = handleWebhookEvent.mock.calls[0];
      expect(prismaArg).toBe(prisma);
      expect(eventArg).toMatchObject(EVENT);
      expect(loggerArg).toEqual(expect.objectContaining({ info: expect.any(Function), warn: expect.any(Function) }));
    });

    it('should pass the Asaas config and the HTTP client as the fourth argument', async () => {
      await post(EVENT);

      const asaasAccess = handleWebhookEvent.mock.calls[0][3];
      expect(asaasAccess).toEqual({ config: config.asaas, httpClient: fetch });
      expect(asaasAccess.config).toBe(config.asaas);
    });

    it('should still answer 200 when the webhook service throws', async () => {
      handleWebhookEvent.mockRejectedValue(new TypeError('db down'));

      const res = await post(EVENT);

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ received: true });
    });

    it('should still answer 200 for an event the service does not recognise', async () => {
      handleWebhookEvent.mockResolvedValue(false);

      const res = await post({ event: 'SOMETHING_NEW' });

      expect(res.statusCode).toBe(200);
    });

    it('should answer 400 for a body without an event', async () => {
      const res = await post({ payment: { id: 'pay_route_1' } });

      expect(res.statusCode).toBe(400);
      expect(handleWebhookEvent).not.toHaveBeenCalled();
    });
  });

  describe('with a bad webhook secret', () => {
    it.each([
      ['a wrong token', { [TOKEN_HEADER]: WRONG_TOKEN }],
      ['no token', {}],
      ['an empty token', { [TOKEN_HEADER]: '' }],
      ['the secret with an extra character', { [TOKEN_HEADER]: `${config.asaas.webhookSecret}x` }],
    ])('should answer 401 with the invalid-secret error for %s', async (_label, headers) => {
      const res = await post(EVENT, headers);

      expect(res.statusCode).toBe(ASAAS_WEBHOOK_ERRORS.INVALID_SECRET.status);
      expect(res.json()).toMatchObject({
        error: ASAAS_WEBHOOK_ERRORS.INVALID_SECRET.code,
        messageCode: ASAAS_WEBHOOK_ERRORS.INVALID_SECRET.messageCode,
        message: expect.any(String),
      });
    });

    it('should not process the event', async () => {
      await post(EVENT, { [TOKEN_HEADER]: WRONG_TOKEN });

      expect(handleWebhookEvent).not.toHaveBeenCalled();
    });
  });
});
