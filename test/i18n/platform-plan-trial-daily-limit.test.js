import { describe, it, expect } from 'vitest';

import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import * as planConstants from '../../src/constants/platform-plan.js';
import { translate } from '../../src/i18n/index.js';
import { aiChatSchema, aiChatStreamSchema } from '../../api/schemas/ai-route.schema.js';

const { PLATFORM_PLAN_ERRORS } = planConstants;

const DAILY_MESSAGE_CAP = 30;
const FORBIDDEN = 403;
const DAILY_LIMIT_ERROR_CODE = 'AI_TRIAL_DAILY_LIMIT';
const DAILY_LIMIT_MESSAGE_CODE = 'platformPlan.aiTrialDailyLimit';
const DAILY_LIMIT_PT_BR =
  'Você atingiu o limite de 30 mensagens por dia do iArnold no período de teste. Volte amanhã ou assine um plano.';
const DAILY_LIMIT_EN_US =
  'You have reached the limit of 30 iArnold messages per day during the free trial. Come back tomorrow or subscribe to a plan.';
const PLATFORM_PLAN_NAMESPACE = 'platformPlan.';
const ERROR_NAMESPACE = 'errors';
const PT_BR = 'pt-BR';
const EN_US = 'en-US';
const LOCALE_FILES = [
  [PT_BR, ptBR],
  [EN_US, enUS],
];
const EXISTING_AI_PLAN_ERRORS = [
  ['AI_NOT_AVAILABLE', { code: 'AI_NOT_AVAILABLE', messageCode: 'platformPlan.aiNotAvailable', status: FORBIDDEN }],
  ['AI_ACTIONS_EXCEEDED', { code: 'AI_ACTIONS_EXCEEDED', messageCode: 'platformPlan.aiActionsExceeded', status: FORBIDDEN }],
];
const CHAT_SCHEMAS = [
  ['aiChatSchema', aiChatSchema],
  ['aiChatStreamSchema', aiChatStreamSchema],
];
const ERROR_CONTRACT_FIELDS = ['error', 'messageCode', 'message', 'details'];

// Lists the platformPlan.* messageCodes declared in PLATFORM_PLAN_ERRORS.
function platformPlanMessageCodes() {
  return Object.values(PLATFORM_PLAN_ERRORS)
    .map((definition) => definition.messageCode)
    .filter((messageCode) => messageCode.startsWith(PLATFORM_PLAN_NAMESPACE));
}

describe('daily iArnold message cap of the free trial: constants', () => {
  it('should export TRIAL_AI_MESSAGES_PER_DAY as 30', () => {
    expect(planConstants.TRIAL_AI_MESSAGES_PER_DAY).toBe(DAILY_MESSAGE_CAP);
  });

  it('should define AI_TRIAL_DAILY_LIMIT in PLATFORM_PLAN_ERRORS as a 403 with its stable codes', () => {
    expect(PLATFORM_PLAN_ERRORS.AI_TRIAL_DAILY_LIMIT).toEqual({
      code: DAILY_LIMIT_ERROR_CODE,
      messageCode: DAILY_LIMIT_MESSAGE_CODE,
      status: FORBIDDEN,
    });
  });

  it.each(EXISTING_AI_PLAN_ERRORS)('should keep the existing %s definition unchanged', (key, definition) => {
    expect(PLATFORM_PLAN_ERRORS[key]).toEqual(definition);
  });

  it('should keep the trial action caps unchanged', () => {
    expect(planConstants).toMatchObject({ TRIAL_AI_ACTIONS_PER_STUDENT: 3, TRIAL_AI_ACTIONS_TRAINER_CAP: 20 });
  });
});

describe('daily iArnold message cap of the free trial: translations', () => {
  it('should register the pt-BR text of platformPlan.aiTrialDailyLimit under errors', () => {
    expect(ptBR.errors[DAILY_LIMIT_MESSAGE_CODE]).toBe(DAILY_LIMIT_PT_BR);
  });

  it('should register the en-US text of platformPlan.aiTrialDailyLimit under errors', () => {
    expect(enUS.errors[DAILY_LIMIT_MESSAGE_CODE]).toBe(DAILY_LIMIT_EN_US);
  });

  it('should translate the messageCode to Portuguese for pt-BR', () => {
    expect(translate(ERROR_NAMESPACE, DAILY_LIMIT_MESSAGE_CODE, PT_BR)).toBe(DAILY_LIMIT_PT_BR);
  });

  it('should translate the messageCode to English for en-US', () => {
    expect(translate(ERROR_NAMESPACE, DAILY_LIMIT_MESSAGE_CODE, EN_US)).toBe(DAILY_LIMIT_EN_US);
  });

  it.each(LOCALE_FILES)('should name the cap of 30 messages in the %s text', (_name, locale) => {
    expect(locale.errors[DAILY_LIMIT_MESSAGE_CODE]).toContain(String(DAILY_MESSAGE_CAP));
  });

  it('should declare the new messageCode among the platformPlan.* codes of PLATFORM_PLAN_ERRORS', () => {
    expect(platformPlanMessageCodes()).toContain(DAILY_LIMIT_MESSAGE_CODE);
  });

  it.each(LOCALE_FILES)('should translate every platformPlan.* messageCode of PLATFORM_PLAN_ERRORS in %s', (_name, locale) => {
    const missing = platformPlanMessageCodes().filter((messageCode) => !locale.errors[messageCode]);

    expect(missing).toEqual([]);
  });
});

describe('chat route schemas document the 403 of a plan refusal', () => {
  it.each(CHAT_SCHEMAS)('should declare 403 with the unified error contract in %s', (_name, schema) => {
    expect(Object.keys(schema.response[FORBIDDEN].properties)).toEqual(expect.arrayContaining(ERROR_CONTRACT_FIELDS));
  });
});
