import { describe, it, expect } from 'vitest';

const PHONE_MODULE = '../../src/helpers/phone.js';

const BR_MOBILE_E164 = '+5511999998888';
const BR_LANDLINE_E164 = '+551133334444';
const PT_MOBILE_E164 = '+351912345678';
const SHORTEST_E164 = '+12345678';
const LONGEST_E164 = '+123456789012345';

// Loads the phone helper lazily so each test fails on its own while the module does not exist
async function loadPhoneHelper() {
  return import(PHONE_MODULE);
}

describe('phone helper: normalizePhone', () => {
  it.each([
    ['a masked Brazilian mobile', '(11) 99999-8888', BR_MOBILE_E164],
    ['bare Brazilian mobile digits', '11999998888', BR_MOBILE_E164],
    ['bare Brazilian landline digits (10)', '1133334444', BR_LANDLINE_E164],
    ['a Brazilian number with a trunk zero', '011999998888', BR_MOBILE_E164],
    ['a Brazilian number with surrounding spaces', '  11999998888  ', BR_MOBILE_E164],
    ['an international number already in E.164', PT_MOBILE_E164, PT_MOBILE_E164],
    ['an international number with spaces after the plus', '+351 912 345 678', PT_MOBILE_E164],
    ['a masked number with country code', '+55 (11) 99999-8888', BR_MOBILE_E164],
    ['the shortest valid E.164 (8 digits)', SHORTEST_E164, SHORTEST_E164],
    ['the longest valid E.164 (15 digits)', LONGEST_E164, LONGEST_E164],
  ])('should return E.164 for %s', async (_label, raw, expected) => {
    const { normalizePhone } = await loadPhoneHelper();

    expect(normalizePhone(raw)).toBe(expected);
  });

  it.each([
    ['a truncated number with country code', '+55119'],
    ['a plus followed by a zero', '+0123456789'],
    ['more than 15 digits after the plus', '+1234567890123456'],
    ['a lone plus', '+'],
    ['letters only', 'abc'],
    ['an empty string', ''],
    ['blank spaces', '   '],
    ['too few local digits (9)', '123456789'],
    ['too many local digits without plus (12)', '123456789012'],
    ['null', null],
    ['undefined', undefined],
  ])('should return null for %s', async (_label, raw) => {
    const { normalizePhone } = await loadPhoneHelper();

    expect(normalizePhone(raw)).toBeNull();
  });
});

