import { describe, it, expect } from 'vitest';

import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import * as planConstants from '../../src/constants/platform-plan.js';
import { translate } from '../../src/i18n/index.js';
import {
  REFUND_FAILED,
  REFUND_FAILED_DEFINITION,
  REFUND_FAILED_EN_US,
  REFUND_FAILED_PT_BR,
} from '../helpers/platform-billing-guarantee-world.js';

const { PLATFORM_PLAN_ERRORS } = planConstants;
const ERROR_NAMESPACE = 'errors';
const PT_BR = 'pt-BR';
const EN_US = 'en-US';
const MESSAGES_BY_LOCALE = [
  [PT_BR, ptBR, REFUND_FAILED_PT_BR],
  [EN_US, enUS, REFUND_FAILED_EN_US],
];
const STABLE_CONFLICT_ERRORS = [
  ['CHECKOUT_CONFLICT', { code: 'PLATFORM_PLAN_CHECKOUT_CONFLICT', messageCode: 'resource.conflict', status: 409 }],
  ['NO_PAID_SUBSCRIPTION', { code: 'PLATFORM_PLAN_NO_PAID_SUBSCRIPTION', messageCode: 'resource.conflict', status: 409 }],
];

describe('platform-plan constants and i18n: refund of the 7-day guarantee', () => {
  describe('PLATFORM_PLAN_ERRORS.REFUND_FAILED', () => {
    it('should be a 502 with the stable code and messageCode', () => {
      expect(PLATFORM_PLAN_ERRORS.REFUND_FAILED).toEqual(REFUND_FAILED_DEFINITION);
    });

    it.each(STABLE_CONFLICT_ERRORS)('should leave %s as it was (regression guard)', (name, definition) => {
      expect(PLATFORM_PLAN_ERRORS[name]).toEqual(definition);
    });
  });

  describe.each(MESSAGES_BY_LOCALE)('locale %s', (locale, messages, expectedText) => {
    it('should declare the refundFailed message in the locale file itself', () => {
      expect(messages[ERROR_NAMESPACE][REFUND_FAILED.messageCode]).toBe(expectedText);
    });

    it('should translate the messageCode to that text', () => {
      expect(translate(ERROR_NAMESPACE, REFUND_FAILED.messageCode, locale)).toBe(expectedText);
    });
  });
});
