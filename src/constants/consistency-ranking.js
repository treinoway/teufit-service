/**
 * Consistency ranking constants
 */

import { BUSINESS_TIMEZONE } from './subscription.js';
import { TrainingCategory } from './training.js';

export const Pillar = Object.freeze({
  WORKOUTS: 'workouts',
  DIET: 'diet',
  CARDIO: 'cardio',
  FEEDBACK: 'feedback',
  HYDRATION: 'hydration',
});

export const pillarValues = Object.freeze(Object.values(Pillar));

// Rest is intentionally absent: it never counts toward any pillar (AD-004)
export const CATEGORY_TO_PILLAR = Object.freeze({
  [TrainingCategory.STRENGTH]: Pillar.WORKOUTS,
  [TrainingCategory.FUNCTIONAL]: Pillar.WORKOUTS,
  [TrainingCategory.MOBILITY]: Pillar.WORKOUTS,
  [TrainingCategory.FLEXIBILITY]: Pillar.WORKOUTS,
  [TrainingCategory.CARDIO]: Pillar.CARDIO,
});

export const WeekStatus = Object.freeze({
  VALID: 'valid',
  NEUTRAL: 'neutral',
  PAUSED: 'paused',
});

export const SeasonStatus = Object.freeze({
  ACTIVE: 'active',
  CLOSED: 'closed',
});

// Why the trainer panel has no current season (PAN-60), mirroring the order of the season rules
export const SeasonNotStartedReason = Object.freeze({
  LAUNCH_PENDING: 'launchPending',
  NO_ACTIVE_STUDENT: 'noActiveStudent',
  BETWEEN_SEASONS: 'betweenSeasons',
});

export const seasonNotStartedReasonValues = Object.freeze(Object.values(SeasonNotStartedReason));

export const DEFAULT_CONFIG = Object.freeze({
  weights: Object.freeze({
    [Pillar.WORKOUTS]: 30,
    [Pillar.DIET]: 30,
    [Pillar.CARDIO]: 15,
    [Pillar.FEEDBACK]: 15,
    [Pillar.HYDRATION]: 10,
  }),
  activePillars: Object.freeze([Pillar.WORKOUTS, Pillar.CARDIO, Pillar.FEEDBACK, Pillar.HYDRATION]),
  seasonWeeks: 4,
  minPodiumWeeks: 2,
  closeWeekday: 0,
  closeHour: 21,
  timeZone: BUSINESS_TIMEZONE,
});

export const MAX_PAUSE_WEEKS_AHEAD = 12;

// Error codes for the consistency ranking (config, pause, season)
export const ConsistencyErrorCode = Object.freeze({
  CONFIG_INVALID: 'CONSISTENCY_CONFIG_INVALID',
  PAUSE_WEEK_NOT_EDITABLE: 'CONSISTENCY_PAUSE_WEEK_NOT_EDITABLE',
  SEASON_NOT_FOUND: 'CONSISTENCY_SEASON_NOT_FOUND',
  TARGET_NOT_EDITABLE: 'CONSISTENCY_TARGET_NOT_EDITABLE',
  TRAINER_PROFILE_MISSING: 'CONSISTENCY_TRAINER_PROFILE_MISSING',
  PRIVACY_INVALID: 'CONSISTENCY_PRIVACY_INVALID',
  SUMMARY_NOT_AVAILABLE: 'CONSISTENCY_SUMMARY_NOT_AVAILABLE',
  CONGRATULATION_INVALID: 'CONSISTENCY_CONGRATULATION_INVALID',
  PUSH_UNAVAILABLE: 'CONSISTENCY_PUSH_UNAVAILABLE',
  MOMENT_INVALID: 'CONSISTENCY_MOMENT_INVALID',
});

export const ConsistencyMessageCode = Object.freeze({
  CONFIG_INVALID: 'consistencyRanking.config.invalid',
  PAUSE_WEEK_NOT_EDITABLE: 'consistencyRanking.pause.weekNotEditable',
  SEASON_NOT_FOUND: 'consistencyRanking.season.notFound',
  TARGET_NOT_EDITABLE: 'consistencyRanking.target.notEditable',
  TRAINER_PROFILE_MISSING: 'trainer.notFound',
  PRIVACY_INVALID: 'consistencyRanking.privacy.invalid',
  SUMMARY_NOT_AVAILABLE: 'consistencyRanking.summary.notAvailable',
  CONGRATULATION_INVALID: 'consistencyRanking.congratulation.invalid',
  PUSH_UNAVAILABLE: 'consistencyRanking.push.unavailable',
  MOMENT_INVALID: 'consistencyRanking.moment.invalid',
});

// Season band shown next to a student's average (AD-011)
export const Faixa = Object.freeze({
  FULL: 'full',
  CONSTANT: 'constant',
  STEADY: 'steady',
  RESTARTING: 'restarting',
  ENTERING: 'entering',
});

// Lower bounds of the Constant and Steady bands; below the Steady bound is Restarting
export const FAIXA_THRESHOLDS = Object.freeze({ constant: 85, steady: 70 });

export const SignalType = Object.freeze({
  QUICK_COMPLETION: 'quick_completion',
  BATCH_LOGGING: 'batch_logging',
});

// Order that breaks ties between equally weak pillars
export const PILLAR_TIE_ORDER = Object.freeze([
  Pillar.WORKOUTS,
  Pillar.CARDIO,
  Pillar.FEEDBACK,
  Pillar.HYDRATION,
  Pillar.DIET,
]);

// Defaults of the trainer panel rules (risk alert, quick completion, batch logging)
export const PANEL_DEFAULTS = Object.freeze({
  riskLimit: 70,
  riskWeeks: 2,
  minWorkoutMinutes: 10,
  batchCount: 5,
  batchMinutes: 30,
});

// Groups of the standings filter chips
export const StandingsFilter = Object.freeze({
  ALL: 'all',
  RISK: 'risk',
  SIGNAL: 'signal',
  ENTERING: 'entering',
  PAUSED: 'paused',
});

export const standingsFilterValues = Object.freeze(Object.values(StandingsFilter));

// Allowed integer ranges of the panel rules the trainer can configure
export const PANEL_RULE_RANGES = Object.freeze({
  riskLimit: Object.freeze({ min: 50, max: 90 }),
  riskWeeks: Object.freeze({ min: 1, max: 4 }),
  minWorkoutMinutes: Object.freeze({ min: 0, max: 60 }),
  batchCount: Object.freeze({ min: 2, max: 20 }),
  batchMinutes: Object.freeze({ min: 10, max: 120 }),
});

// Version of the privacy term the student accepts; a choice stored under another version counts as pending (APP-21)
export const CONSISTENCY_PRIVACY_TERM_VERSION = '2026-11-v1';

// How a student appears to the other participants of a championship (APP-20 to APP-24)
export const AppearAs = Object.freeze({
  NAME: 'name',
  ANONYMOUS: 'anonymous',
  PENDING: 'pending',
});

// Choices a student can store; pending only means there is no valid choice
export const appearAsChoiceValues = Object.freeze([AppearAs.NAME, AppearAs.ANONYMOUS]);

// Name shown for a participant hidden from the viewer: anonymous, pending, minor or anonymous championship (APP-22, APP-24, APP-42, APP-64)
export const ANONYMOUS_DISPLAY_NAME = 'Aluno do time';

// Rows per page of the full championship list a student reads (APP-14)
export const STUDENT_BOARD_PAGE_SIZE = 20;

// Age from which a student appears by name and sees the championship standings (APP-42)
export const ADULT_AGE = 18;

// State of the student overview: ok, or no active trainer link (APP-34)
export const StudentOverviewState = Object.freeze({
  OK: 'ok',
  NO_TRAINER: 'no_trainer',
});

// Status of each week in the student's championship strip (APP-27)
export const WeekStripStatus = Object.freeze({
  FULL: 'full',
  BELOW: 'below',
  PAUSED: 'paused',
  NEUTRAL: 'neutral',
  LIVE: 'live',
  FUTURE: 'future',
});

// Singular and plural nouns of each pillar in the "Faltam..." sentence (APP-04)
export const PILLAR_MISSING_NOUNS = Object.freeze({
  [Pillar.WORKOUTS]: Object.freeze(['treino', 'treinos']),
  [Pillar.CARDIO]: Object.freeze(['cardio', 'cardios']),
  [Pillar.FEEDBACK]: Object.freeze(['check-in', 'check-ins']),
  [Pillar.HYDRATION]: Object.freeze(['dia de hidratação', 'dias de hidratação']),
  [Pillar.DIET]: Object.freeze(['dia de dieta', 'dias de dieta']),
});

// Sentence of a week with nothing missing in the active pillars (APP-04)
export const WEEK_COMPLETE_SENTENCE = 'Tudo feito: tua semana tá completa.';

// Streak thresholds the trainer can choose; 100 is the default (GAM-01)
export const StreakThreshold = Object.freeze({
  FULL: 100,
  HIGH: 85,
});

export const streakThresholdValues = Object.freeze(Object.values(StreakThreshold));

// A student earns one joker every 4 valid closed weeks, with any trainer (AD-036)
export const JOKER_EVERY_WEEKS = 4;

// Most jokers a student can hold at once (AD-036)
export const MAX_JOKERS_HELD = 1;

// Defaults of the student features the trainer can turn off (F4)
export const STUDENT_FEATURES_DEFAULTS = Object.freeze({
  streakThreshold: StreakThreshold.FULL,
  jokerEnabled: true,
  badgesEnabled: true,
  remindersEnabled: true,
});

// Seal types: championship seals live on the championship, streak and milestone seals on the student (GAM-13)
export const BadgeType = Object.freeze({
  CHAMPIONSHIP_100: 'championship_100',
  PODIUM: 'podium',
  BIGGEST_EVOLUTION: 'biggest_evolution',
  STREAK: 'streak',
  MILESTONE: 'milestone',
});

export const badgeTypeValues = Object.freeze(Object.values(BadgeType));

// Streak lengths that grant a Sequência seal (GAM-11)
export const STREAK_BADGE_LEVELS = Object.freeze([4, 12, 24]);

// Total weeks at 100% that grant a Marco seal, never reset (GAM-12)
export const MILESTONE_BADGE_LEVELS = Object.freeze([10, 25, 50, 100]);

// Positions that grant the Pódio seal, ties included (GAM-09)
export const PODIUM_BADGE_MAX_POSITION = 3;

// Minimum rise in points for the Maior evolução seal (GAM-10)
export const BIGGEST_EVOLUTION_MIN_RISE = 10;

// Placeholder for the missing parts of a seal unique key (type:level:challengeId)
export const BADGE_KEY_EMPTY = '-';

// Kinds of notification sent to a student (GAM-37 to GAM-39, GAM-31)
export const NotificationKind = Object.freeze({
  WEEK_REMINDER: 'week_reminder',
  WEEK_RESULT: 'week_result',
  CHAMPIONSHIP_RESULT: 'championship_result',
  CONGRATS: 'congrats',
});

// Life cycle of a notification log row (GAM-42, GAM-45, GAM-46)
export const NotificationStatus = Object.freeze({
  PENDING: 'pending',
  SENT: 'sent',
  FAILED: 'failed',
  SKIPPED: 'skipped',
});

// Why a notification was skipped (GAM-36, GAM-45)
export const NotificationSkipReason = Object.freeze({
  NO_TOKEN: 'no_token',
  INVALID_TOKEN: 'invalid_token',
  WEEKLY_LIMIT: 'weekly_limit',
  PUSH_DISABLED: 'push_disabled',
});

// Most system notifications a student receives per week (GAM-40)
export const MAX_SYSTEM_NOTIFICATIONS_PER_WEEK = 2;

// Sending window in the trainer's time zone: from 8h until 21h (GAM-40)
export const NOTIFICATION_WINDOW = Object.freeze({ startHour: 8, endHour: 21 });

// Hours before the trainer's weekly close when the Sunday reminder goes out (GAM-37)
export const REMINDER_HOURS_BEFORE_CLOSE = 3;

// Monday hour, in the trainer's time zone, of the week result (GAM-38)
export const WEEK_RESULT_HOUR = 9;

// Device platforms of a push token (GAM-34)
export const PushPlatform = Object.freeze({
  IOS: 'ios',
  ANDROID: 'android',
});

export const pushPlatformValues = Object.freeze(Object.values(PushPlatform));

// Student moments shown once in the app (GAM-15, GAM-18)
export const MomentKind = Object.freeze({
  WEEK_CLOSED: 'week_closed',
  CHAMPIONSHIP_CLOSED: 'championship_closed',
});

export const momentKindValues = Object.freeze(Object.values(MomentKind));

// Who receives reminders, week results and championship messages; "all" in every environment (AD-078)
export const ConsistencyRemindersScope = Object.freeze({
  ALL: 'all',
  ADMINS: 'admins',
});

export const DEFAULT_REMINDERS_SCOPE = ConsistencyRemindersScope.ALL;

// App routes a notification opens when tapped (GAM-43, AD-076)
export const NotificationRoute = Object.freeze({
  HOME: '/home',
  WEEK_CLOSED: '/ranking/moments/week',
  CHAMPIONSHIP_CLOSED: '/ranking/moments/championship',
});
