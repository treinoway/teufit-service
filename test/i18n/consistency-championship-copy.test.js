import { describe, expect, it } from 'vitest';
import ptBR from '../../src/i18n/locales/pt-BR.js';
import enUS from '../../src/i18n/locales/en-US.js';
import { WEEK_COMPLETE_SENTENCE, WeekStatus, WeekStripStatus } from '../../src/constants/consistency-ranking.js';

const WEEK_STRIP_STATUS_NAMESPACE = 'consistencyWeekStripStatus';
const WEEK_STATUS_NAMESPACE = 'consistencyWeekStatus';

describe('championship copy of the student week strip', () => {
  it.each([
    { language: 'pt-BR', locale: ptBR, status: WeekStripStatus.BELOW, label: 'Incompleta' },
    { language: 'pt-BR', locale: ptBR, status: WeekStripStatus.NEUTRAL, label: 'Não conta' },
    { language: 'en-US', locale: enUS, status: WeekStripStatus.BELOW, label: 'Incomplete' },
    { language: 'en-US', locale: enUS, status: WeekStripStatus.NEUTRAL, label: "Doesn't count" },
  ])('should label the strip status $status in $language as $label', ({ locale, status, label }) => {
    expect(locale.categorical[WEEK_STRIP_STATUS_NAMESPACE][status]).toBe(label);
  });

  it.each([
    { language: 'pt-BR', locale: ptBR, labels: { [WeekStatus.VALID]: 'Válida', [WeekStatus.NEUTRAL]: 'Neutra', [WeekStatus.PAUSED]: 'Pausada' } },
    { language: 'en-US', locale: enUS, labels: { [WeekStatus.VALID]: 'Valid', [WeekStatus.NEUTRAL]: 'Neutral', [WeekStatus.PAUSED]: 'Paused' } },
  ])('should keep the trainer week status labels in $language unchanged', ({ locale, labels }) => {
    expect(locale.categorical[WEEK_STATUS_NAMESPACE]).toEqual(labels);
  });
});

describe('WEEK_COMPLETE_SENTENCE', () => {
  it('should speak of a complete week, not a closed one, like the missing sentence', () => {
    expect(WEEK_COMPLETE_SENTENCE).toBe('Tudo feito: tua semana tá completa.');
  });
});
