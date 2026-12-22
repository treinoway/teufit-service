import { describe, it, expect, vi, beforeAll } from 'vitest';
import { decodeJwt, exportPKCS8, generateKeyPair } from 'jose';
import { createFcmClient } from '../../../src/services/push/fcm-client.js';

const PROJECT_ID = 'teufit-test';
const CLIENT_EMAIL = 'push@teufit-test.iam.gserviceaccount.com';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = `https://fcm.googleapis.com/v1/projects/${PROJECT_ID}/messages:send`;
const DEVICE_TOKEN = 'device-token-1';
const MESSAGE = Object.freeze({ title: 'Faltam 3h pra fechar a semana.', body: 'Falta 1 treino.', data: { route: '/home' } });

let privateKey;

// Minimal fetch Response double
function response(status, body = {}) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// fetch double: the OAuth endpoint answers with an access token, the send endpoint with the given responses in order
function fetchWith(...sendResponses) {
  const queue = [...sendResponses];
  return vi.fn(async (url) => {
    if (url === TOKEN_URL) return response(200, { access_token: 'oauth-token', expires_in: 3600 });
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  });
}

// FCM v1 error body with the FcmError detail code
function fcmError(status, errorStatus, errorCode) {
  return {
    error: {
      code: status,
      status: errorStatus,
      details: errorCode ? [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode }] : [],
    },
  };
}

// Client with the test credentials and the given fetch
function clientWith(fetch) {
  return createFcmClient({ projectId: PROJECT_ID, clientEmail: CLIENT_EMAIL, privateKey, fetch });
}

beforeAll(async () => {
  const { privateKey: key } = await generateKeyPair('RS256', { extractable: true });
  privateKey = await exportPKCS8(key);
});

describe('createFcmClient', () => {
  it('returns null without credentials', () => {
    expect(createFcmClient({ projectId: PROJECT_ID, clientEmail: null, privateKey, fetch: vi.fn() })).toBeNull();
    expect(createFcmClient({ projectId: PROJECT_ID, clientEmail: CLIENT_EMAIL, privateKey: '', fetch: vi.fn() })).toBeNull();
    expect(createFcmClient({ projectId: '', clientEmail: CLIENT_EMAIL, privateKey, fetch: vi.fn() })).toBeNull();
  });

  it('sends the message to FCM HTTP v1 with an OAuth token signed for the service account', async () => {
    const fetch = fetchWith(response(200, { name: 'projects/teufit-test/messages/1' }));

    const result = await clientWith(fetch).send(DEVICE_TOKEN, MESSAGE);

    expect(result).toEqual({ ok: true });
    const [tokenUrl, tokenInit] = fetch.mock.calls[0];
    expect(tokenUrl).toBe(TOKEN_URL);
    const form = new URLSearchParams(tokenInit.body);
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
    const claims = decodeJwt(form.get('assertion'));
    expect(claims.iss).toBe(CLIENT_EMAIL);
    expect(claims.aud).toBe(TOKEN_URL);
    expect(claims.scope).toBe('https://www.googleapis.com/auth/firebase.messaging');
    const [sendUrl, sendInit] = fetch.mock.calls[1];
    expect(sendUrl).toBe(SEND_URL);
    expect(sendInit.headers.Authorization).toBe('Bearer oauth-token');
    expect(JSON.parse(sendInit.body)).toEqual({
      message: { token: DEVICE_TOKEN, notification: { title: MESSAGE.title, body: MESSAGE.body }, data: MESSAGE.data },
    });
  });

  it('reuses the OAuth token for 55 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T18:00:00Z'));
    const fetch = fetchWith(response(200), response(200), response(200));
    const client = clientWith(fetch);

    await client.send(DEVICE_TOKEN, MESSAGE);
    vi.setSystemTime(new Date('2026-12-20T18:54:00Z'));
    await client.send(DEVICE_TOKEN, MESSAGE);
    vi.setSystemTime(new Date('2026-12-20T18:56:00Z'));
    await client.send(DEVICE_TOKEN, MESSAGE);
    vi.useRealTimers();

    const tokenCalls = fetch.mock.calls.filter(([url]) => url === TOKEN_URL);
    expect(tokenCalls).toHaveLength(2);
  });

  it('GAM-36 reports an invalid token', async () => {
    const unregistered = await clientWith(fetchWith(response(404, fcmError(404, 'NOT_FOUND', 'UNREGISTERED')))).send(DEVICE_TOKEN, MESSAGE);
    const invalid = await clientWith(fetchWith(response(400, fcmError(400, 'INVALID_ARGUMENT', 'INVALID_ARGUMENT')))).send(DEVICE_TOKEN, MESSAGE);

    expect(unregistered).toEqual({ invalidToken: true });
    expect(invalid).toEqual({ invalidToken: true });
  });

  it('GAM-46 reports a transient failure on 429 and 5xx', async () => {
    const throttled = await clientWith(fetchWith(response(429, fcmError(429, 'RESOURCE_EXHAUSTED', 'QUOTA_EXCEEDED')))).send(DEVICE_TOKEN, MESSAGE);
    const down = await clientWith(fetchWith(response(503, fcmError(503, 'UNAVAILABLE', 'UNAVAILABLE')))).send(DEVICE_TOKEN, MESSAGE);
    const internal = await clientWith(fetchWith(response(500, {}))).send(DEVICE_TOKEN, MESSAGE);
    const network = await clientWith(fetchWith(new TypeError('fetch failed'))).send(DEVICE_TOKEN, MESSAGE);

    expect(throttled).toEqual({ transient: true });
    expect(down).toEqual({ transient: true });
    expect(internal).toEqual({ transient: true });
    expect(network).toEqual({ transient: true });
  });

  it('GAM-46 reports a transient failure when the OAuth token cannot be obtained', async () => {
    const fetch = vi.fn(async () => response(503, {}));

    expect(await clientWith(fetch).send(DEVICE_TOKEN, MESSAGE)).toEqual({ transient: true });
  });
});
