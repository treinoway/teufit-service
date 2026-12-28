/**
 * FCM HTTP v1 client: OAuth token of the service account signed with jose, no firebase-admin (AD-023).
 */

import { SignJWT, importPKCS8 } from 'jose';

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
const ASSERTION_TTL_SECONDS = 3600;
const ACCESS_TOKEN_CACHE_MS = 55 * 60 * 1000;
const INVALID_TOKEN_CODES = new Set(['UNREGISTERED', 'INVALID_ARGUMENT']);
const HTTP_NOT_FOUND = 404;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

const OK = Object.freeze({ ok: true });
const INVALID_TOKEN = Object.freeze({ invalidToken: true });
const TRANSIENT = Object.freeze({ transient: true });

// Private key as stored in an env var, with "\n" escapes turned into line breaks
function pemOf(privateKey) {
  return privateKey.replace(/\\n/g, '\n');
}

// Signed JWT assertion the OAuth endpoint exchanges for an access token
async function assertionOf({ clientEmail, privateKey }) {
  const key = await importPKCS8(pemOf(privateKey), 'RS256');
  const issuedAt = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(clientEmail)
    .setAudience(TOKEN_URL)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + ASSERTION_TTL_SECONDS)
    .sign(key);
}

// Access token from the OAuth endpoint, or null when it refuses
async function requestAccessToken(credentials, fetch) {
  const body = new URLSearchParams({ grant_type: JWT_BEARER_GRANT, assertion: await assertionOf(credentials) });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) return null;
  const { access_token: accessToken } = await res.json();
  return accessToken ?? null;
}

// FcmError code (or the Google status) of an error response body
function errorCodesOf(body) {
  const details = body?.error?.details ?? [];
  return [body?.error?.status, ...details.map((detail) => detail.errorCode)].filter(Boolean);
}

// Outcome of an FCM send response: ok, invalid token, or transient
async function outcomeOf(res) {
  if (res.ok) return OK;
  if (res.status === HTTP_TOO_MANY_REQUESTS || res.status >= HTTP_SERVER_ERROR) return TRANSIENT;
  const body = await res.json().catch(() => null);
  const codes = errorCodesOf(body);
  if (res.status === HTTP_NOT_FOUND || codes.some((code) => INVALID_TOKEN_CODES.has(code))) return INVALID_TOKEN;
  return TRANSIENT;
}

// FCM v1 message body; data values must be strings
function messageBody(token, { title, body, data = {} }) {
  const notification = title ? { title, body } : { body };
  const stringData = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, String(value)]));
  return JSON.stringify({ message: { token, notification, data: stringData } });
}

/**
 * Creates the FCM sender, or null without the project id or the service account credentials (the caller logs the send as skipped).
 *
 * @param {{ projectId: string|null, clientEmail: string|null, privateKey: string|null, fetch?: Function }} options
 * @returns {{ send: (token: string, message: { title?: string, body: string, data?: object }) => Promise<{ ok?: true, invalidToken?: true, transient?: true }> }|null}
 */
export function createFcmClient({ projectId, clientEmail, privateKey, fetch = globalThis.fetch }) {
  if (!projectId || !clientEmail || !privateKey) return null;
  const sendUrl = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const cache = { token: null, expiresAt: 0 };

  async function accessToken() {
    if (cache.token && Date.now() < cache.expiresAt) return cache.token;
    cache.token = await requestAccessToken({ clientEmail, privateKey }, fetch);
    cache.expiresAt = Date.now() + ACCESS_TOKEN_CACHE_MS;
    return cache.token;
  }

  async function send(token, message) {
    try {
      const bearer = await accessToken();
      if (!bearer) return TRANSIENT;
      const res = await fetch(sendUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
        body: messageBody(token, message),
      });
      const outcome = await outcomeOf(res);
      if (outcome === TRANSIENT) cache.token = null;
      return outcome;
    } catch {
      cache.token = null;
      return TRANSIENT;
    }
  }

  return { send };
}
