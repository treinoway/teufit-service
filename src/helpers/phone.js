import {
  BRAZIL_COUNTRY_CODE,
  BRAZIL_LOCAL_PHONE_LENGTHS,
  OLD_APP_WHATSAPP_MASK_DIGITS,
  PHONE_E164_PATTERN,
} from '../constants/phone.js';

const E164_REGEX = new RegExp(PHONE_E164_PATTERN);
const INTERNATIONAL_PREFIX = '+';

// E.164 of the digits of a number typed with "+" (country code kept), or null when out of range
function internationalToE164(digits) {
  const candidate = `${INTERNATIONAL_PREFIX}${digits}`;
  return E164_REGEX.test(candidate) ? candidate : null;
}

// E.164 of a number typed without "+": leading zeros dropped, 10 or 11 local digits get the Brazilian country code
function localToE164(digits) {
  const local = digits.replace(/^0+/, '');
  if (!BRAZIL_LOCAL_PHONE_LENGTHS.includes(local.length)) return null;
  return `${INTERNATIONAL_PREFIX}${BRAZIL_COUNTRY_CODE}${local}`;
}

/**
 * Normalizes a free-text phone (masked, bare digits or international) to E.164, with the rules of the web wa.me link (replayed in SQL by the `*_add_user_phone` migration).
 *
 * @param {string|null|undefined} raw
 * @returns {string|null} E.164 phone (e.g. "+5511999998888"), or null when it cannot be normalized
 */
export function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (trimmed.startsWith(INTERNATIONAL_PREFIX)) return internationalToE164(digits);
  return localToE164(digits);
}

/**
 * True when an incoming whatsapp is the stored one re-sent by an old app: same digits, or exactly the first 11 digits of a longer stored number (cut by the old 11-digit mask, whatever the stored format).
 *
 * @param {string|null|undefined} stored - Raw whatsapp currently saved on the user's socials
 * @param {string|null|undefined} incoming - Raw whatsapp of the request body
 * @returns {boolean}
 */
export function isSameOrTruncatedPhone(stored, incoming) {
  if (typeof stored !== 'string' || typeof incoming !== 'string') return false;
  const storedDigits = stored.replace(/\D/g, '');
  const incomingDigits = incoming.replace(/\D/g, '');
  if (!storedDigits) return false;
  if (incomingDigits === storedDigits) return true;
  return (
    storedDigits.length > OLD_APP_WHATSAPP_MASK_DIGITS &&
    incomingDigits.length === OLD_APP_WHATSAPP_MASK_DIGITS &&
    storedDigits.startsWith(incomingDigits)
  );
}

/**
 * True when an incoming whatsapp without digits re-sends a non-empty stored whatsapp without digits (e.g. "n/a" masked to "" by an old app).
 *
 * @param {string|null|undefined} stored - Raw whatsapp currently saved on the user's socials
 * @param {string|null|undefined} incoming - Raw whatsapp of the request body
 * @returns {boolean}
 */
export function isDigitlessResend(stored, incoming) {
  if (typeof stored !== 'string' || typeof incoming !== 'string') return false;
  if (!stored.trim()) return false;
  return !/\d/.test(stored) && !/\d/.test(incoming);
}
