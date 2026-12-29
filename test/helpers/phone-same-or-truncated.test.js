import { describe, it, expect } from 'vitest';
import { isSameOrTruncatedPhone } from '../../src/helpers/phone.js';

const STORED_INTERNATIONAL = '+5511999998888';
const STORED_INTERNATIONAL_DIGITS = '5511999998888';
const STORED_MASKED_LOCAL = '(11) 99999-8888';
const STORED_LOCAL_DIGITS = '11999998888';
const TRUNCATED_INTERNATIONAL_DIGITS = '55119999988';
const TRUNCATED_LOCAL_DIGITS = '1199999';
const DIFFERENT_NUMBER = '+5521988887777';
const STORED_COUNTRY_CODE_DIGITS = '5511999998888';
const STORED_SPACED_COUNTRY_CODE = '55 11 99999-8888';
const STORED_TRUNK_PREFIX_DIGITS = '011999998888';
const TRUNCATED_TRUNK_PREFIX_DIGITS = '01199999888';
const SHORT_INTERNATIONAL_PREFIX = '5511999';
const TWELVE_DIGIT_PREFIX = '551199999888';
const NOT_A_PREFIX_ELEVEN_DIGITS = '55219999988';

describe('isSameOrTruncatedPhone (src/helpers/phone.js)', () => {
  describe('same digits', () => {
    it('should return true when a masked local stored number matches the same bare digits', () => {
      expect(isSameOrTruncatedPhone(STORED_MASKED_LOCAL, STORED_LOCAL_DIGITS)).toBe(true);
    });

    it('should return true when a "+" stored number matches the same digits without "+"', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, STORED_INTERNATIONAL_DIGITS)).toBe(true);
    });

    it('should return true when both sides are formatted the same way', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, STORED_INTERNATIONAL)).toBe(true);
    });
  });

  describe('truncated by the old mask', () => {
    it('should return true when the old mask cut a "+" stored number to its first 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, TRUNCATED_INTERNATIONAL_DIGITS)).toBe(true);
    });

    it('should treat a stored number with spaces before "+" as international', () => {
      expect(isSameOrTruncatedPhone(`  ${STORED_INTERNATIONAL}`, TRUNCATED_INTERNATIONAL_DIGITS)).toBe(true);
    });

    it('should return true when the old mask cut a stored number without "+" to its first 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_COUNTRY_CODE_DIGITS, TRUNCATED_INTERNATIONAL_DIGITS)).toBe(true);
    });

    it('should return true when the old mask cut a stored number with a trunk zero to its first 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_TRUNK_PREFIX_DIGITS, TRUNCATED_TRUNK_PREFIX_DIGITS)).toBe(true);
    });

    it('should return true when a stored number formatted with spaces was cut to its first 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_SPACED_COUNTRY_CODE, TRUNCATED_INTERNATIONAL_DIGITS)).toBe(true);
    });

    it('should return false when the stored number has only 11 digits even if the incoming digits are a prefix', () => {
      expect(isSameOrTruncatedPhone(STORED_MASKED_LOCAL, TRUNCATED_LOCAL_DIGITS)).toBe(false);
    });

    it('should return false when bare 11 stored digits are followed by a shorter prefix', () => {
      expect(isSameOrTruncatedPhone(STORED_LOCAL_DIGITS, TRUNCATED_LOCAL_DIGITS)).toBe(false);
    });

    it('should return false when the incoming prefix of a "+" stored number is shorter than 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, SHORT_INTERNATIONAL_PREFIX)).toBe(false);
    });

    it('should return false when the incoming prefix of a "+" stored number is longer than 11 digits', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, TWELVE_DIGIT_PREFIX)).toBe(false);
    });

    it('should return false when the incoming digits are longer than the stored ones', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, `${STORED_INTERNATIONAL_DIGITS}9`)).toBe(false);
    });
  });

  describe('empty or missing values', () => {
    it('should return false when the incoming value is an empty string', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, '')).toBe(false);
    });

    it('should return false when the incoming value has no digits', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, '+ ( ) -')).toBe(false);
    });

    it.each([
      ['null', null],
      ['an empty string', ''],
      ['undefined', undefined],
    ])('should return false when the stored value is %s', (_label, stored) => {
      expect(isSameOrTruncatedPhone(stored, STORED_INTERNATIONAL_DIGITS)).toBe(false);
    });

    it('should return false when both values are empty strings', () => {
      expect(isSameOrTruncatedPhone('', '')).toBe(false);
    });
  });

  describe('non-string inputs', () => {
    it.each([
      ['a number', 5511999998888],
      ['an object', { phone: STORED_INTERNATIONAL }],
      ['an array', [STORED_INTERNATIONAL]],
    ])('should return false when the stored value is %s', (_label, stored) => {
      expect(isSameOrTruncatedPhone(stored, STORED_INTERNATIONAL_DIGITS)).toBe(false);
    });

    it.each([
      ['a number', 5511999998888],
      ['null', null],
      ['undefined', undefined],
    ])('should return false when the incoming value is %s', (_label, incoming) => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, incoming)).toBe(false);
    });
  });

  describe('different numbers', () => {
    it('should return false when the incoming number is a different number', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, DIFFERENT_NUMBER)).toBe(false);
    });

    it('should return false when shorter incoming digits are not a prefix of a "+" stored number', () => {
      expect(isSameOrTruncatedPhone(STORED_INTERNATIONAL, NOT_A_PREFIX_ELEVEN_DIGITS)).toBe(false);
    });

    it('should return false when 11 incoming digits are not a prefix of a stored number without "+"', () => {
      expect(isSameOrTruncatedPhone(STORED_COUNTRY_CODE_DIGITS, NOT_A_PREFIX_ELEVEN_DIGITS)).toBe(false);
    });

    it('should return false when a local stored number differs from the incoming digits', () => {
      expect(isSameOrTruncatedPhone(STORED_MASKED_LOCAL, '21988887777')).toBe(false);
    });
  });
});
