import { parseBool } from '../../src/helpers/env.js';
import { LANGFUSE_CONTENT_MODES, LANGFUSE_DEFAULTS } from '../../src/constants/ai-tracing.js';
import { PLATFORM_BILLING_MODES } from '../../src/constants/platform-plan.js';
import { ConsistencyRemindersScope, DEFAULT_REMINDERS_SCOPE } from '../../src/constants/consistency-ranking.js';

const DEFAULT_EMAIL_VERIFICATION_ENFORCED_FROM = '2026-11-18T00:00:00.000Z';

// Comma-separated list → normalized (trimmed, lowercased), non-empty emails.
// Used to parse BETA_TESTER_EMAILS below.
function parseEmailAllowlist(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
}

// Parses PLATFORM_BILLING_ENABLED: `admins` (trimmed, any case) bills only the admin trainers; anything else is read as a boolean switch.
function parseBillingMode(raw) {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (normalized === PLATFORM_BILLING_MODES.ADMINS) return PLATFORM_BILLING_MODES.ADMINS;
  return parseBool(raw, false);
}

// Parses a positive integer env var, falling back when unset, blank or invalid.
function parsePositiveInt(raw, fallback) {
  const parsed = Number.parseInt(raw, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

// Resolves LANGFUSE_CONTENT_MODE, falling back to masked for unset or invalid values.
function parseLangfuseContentMode(raw) {
  const mode = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.values(LANGFUSE_CONTENT_MODES).includes(mode) ? mode : LANGFUSE_DEFAULTS.CONTENT_MODE;
}

// Tells whether both Langfuse keys are present and not blank.
function hasLangfuseKeys() {
  return Boolean(process.env.LANGFUSE_PUBLIC_KEY?.trim() && process.env.LANGFUSE_SECRET_KEY?.trim());
}

// Resolves EMAIL_VERIFICATION_ENFORCED_FROM, falling back to the default cut-off for unset or unparseable values.
function parseEnforcedFrom(raw) {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  return candidate && !Number.isNaN(new Date(candidate).getTime()) ? candidate : DEFAULT_EMAIL_VERIFICATION_ENFORCED_FROM;
}

// Resolves CONSISTENCY_REMINDERS_SCOPE: `admins` (trimmed, any case) reaches only the students of admin trainers; anything else is "all" (AD-078).
function parseRemindersScope(raw) {
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return normalized === ConsistencyRemindersScope.ADMINS ? ConsistencyRemindersScope.ADMINS : DEFAULT_REMINDERS_SCOPE;
}

// Resolves an env date (BETA_END_DATE, FOUNDER_SIGNUP_END_DATE) to an ISO instant, or null when unset or unparseable.
function parseIsoInstant(raw) {
  const candidate = typeof raw === 'string' ? raw.trim() : '';
  if (!candidate) return null;
  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

export default {
  // Isolated read-only pool for the manager (backoffice) queries; see src/db-admin.js.
  adminDb: {
    url: process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL,
    poolMax: parsePositiveInt(process.env.ADMIN_DB_POOL_MAX, 2),
    statementTimeoutMs: parsePositiveInt(process.env.ADMIN_DB_STATEMENT_TIMEOUT_MS, 5000),
  },
  auth: {
    accessTokenTtlSeconds: 60 * 15, // 15 minutes
    refreshTokenTtlSeconds: 60 * 60 * 24 * 7, // 7 days
    // Returning the reset code in the forgot-password body defeats the email
    // proof. Only development and test turn this on; never staging/production.
    exposeResetTokenInResponse: false,
    // Per-email silent throttle on issuing reset codes (a throttled request
    // still gets the uniform 200, it just sends nothing).
    passwordResetCooldownMs: 60 * 1000,
    passwordResetMaxPerHour: 5,
    // Temporary: accepts the old mobile body {token, password, passwordConfirmation}
    // on POST /auth/reset-password. Remove 1 day after the mobile release that
    // sends {email, code}. Kill switch: LEGACY_RESET_TOKEN_ENABLED=false.
    legacyResetToken: {
      enabled: parseBool(process.env.LEGACY_RESET_TOKEN_ENABLED, true),
      // One global bucket (constant key): a code without an email is matchable against any user.
      rateLimit: { max: 30, timeWindow: '1 minute' },
      rateLimitHourly: { max: 100, timeWindow: '1 hour' },
      // Process-local: opens after maxInvalid wrong codes inside windowMs and stays open until restart.
      circuitBreaker: { maxInvalid: 30, windowMs: 3600000 },
    },
  },
  sentry: {
    // Optional — all Sentry calls are no-ops when DSN is absent.
    dsn: process.env.SENTRY_DSN || null,
    environment: process.env.SENTRY_ENVIRONMENT || 'beta',
    // Fraction of requests traced for performance (0..1). Default 0.1 (10%) keeps
    // prod within Sentry quota; set SENTRY_TRACES_SAMPLE_RATE=1.0 in staging for
    // full traces, or =0 to disable tracing in an environment. Empty/unset → 0.1.
    tracesSampleRate: process.env.SENTRY_TRACES_SAMPLE_RATE
      ? Number(process.env.SENTRY_TRACES_SAMPLE_RATE)
      : 0.1,
  },
  langfuse: {
    // On only in staging/production with both keys; development opts in via LANGFUSE_FORCE_LOCAL
    // (development.js) and test never does (test.js).
    enabled: LANGFUSE_DEFAULTS.ENABLED_NODE_ENVS.includes(process.env.NODE_ENV) && hasLangfuseKeys(),
    publicKey: process.env.LANGFUSE_PUBLIC_KEY?.trim() || null,
    secretKey: process.env.LANGFUSE_SECRET_KEY?.trim() || null,
    baseUrl: process.env.LANGFUSE_BASE_URL?.trim() || LANGFUSE_DEFAULTS.BASE_URL,
    environment: process.env.LANGFUSE_TRACING_ENVIRONMENT?.trim() || process.env.NODE_ENV || 'development',
    release: process.env.RAILWAY_GIT_COMMIT_SHA || null,
    contentMode: parseLangfuseContentMode(process.env.LANGFUSE_CONTENT_MODE),
    flushAt: LANGFUSE_DEFAULTS.FLUSH_AT,
    flushIntervalSeconds: LANGFUSE_DEFAULTS.FLUSH_INTERVAL_SECONDS,
    maxQueueSize: parsePositiveInt(process.env.LANGFUSE_MAX_QUEUE_SIZE, LANGFUSE_DEFAULTS.MAX_QUEUE_SIZE),
  },
  rollbar: {
    // Optional — src/rollbar.js exports null (every call is skipped) when the token is absent.
    accessToken: process.env.ROLLBAR_ACCESS_TOKEN || null,
    environment: process.env.ROLLBAR_ENVIRONMENT || 'beta',
    // Railway injects the deployed commit SHA; lets Rollbar tie errors to a deploy.
    codeVersion: process.env.RAILWAY_GIT_COMMIT_SHA || null,
  },
  // Stripe bills the trainer platform subscription. Without STRIPE_SECRET_KEY there is no client and the billing routes answer 404.
  // Read at call time (the webhook secret too), never captured at import.
  stripe: {
    secretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  },
  // Platform subscriptions of trainers. Read at call time by the services, never captured at import.
  platformBilling: {
    // Master switch: true bills every trainer, false keeps every trainer on the free beta behaviour, 'admins' bills only the trainers whose user holds the admin role.
    enabled: parseBillingMode(process.env.PLATFORM_BILLING_ENABLED),
    // ISO instant the beta ends (e.g. 2027-02-15T23:59:59-03:00); null means the beta has no end.
    betaEndDate: parseIsoInstant(process.env.BETA_END_DATE),
    // ISO instant until which a trainer who signs up before it may buy a first subscription at the founder price; null means the offer is off.
    founderSignupEndDate: parseIsoInstant(process.env.FOUNDER_SIGNUP_END_DATE),
    trialDays: parsePositiveInt(process.env.PLATFORM_TRIAL_DAYS, 14),
    founderDiscountPercent: parsePositiveInt(process.env.FOUNDER_DISCOUNT_PERCENT, 40),
    // Days after the beta end that the founder offer lasts for a trainer who never subscribed, and that the first charge of a plan bought during the beta waits.
    founderGraceDays: parsePositiveInt(process.env.FOUNDER_GRACE_DAYS, 30),
  },
  // Push to the student app through FCM HTTP v1 (F4, AD-023). Read at tick time by the consistency close job.
  push: {
    // Master switch, off by default: with it off (or without the service account) no push is sent.
    enabled: parseBool(process.env.ENABLE_PUSH, false),
    projectId: process.env.FIREBASE_PROJECT_ID?.trim() || null,
    clientEmail: process.env.FCM_CLIENT_EMAIL?.trim() || null,
    // PEM of the service account; "\\n" escapes are turned into line breaks by the FCM client.
    privateKey: process.env.FCM_PRIVATE_KEY?.trim() || null,
  },
  consistencyReminders: {
    // Who receives the Sunday reminder, the Monday result and the championship end message: all (default) or admins.
    scope: parseRemindersScope(process.env.CONSISTENCY_REMINDERS_SCOPE),
  },
  web: {
    // Web app origin: trainer-invite magic link (`${baseUrl}/invite?code=...`), dashboard link and email image assets (`${baseUrl}/img/...`).
    baseUrl: process.env.WEB_BASE_URL || 'https://app.teufit.com.br',
  },
  stores: {
    // Store listing links embedded in student emails. Both apps are published, so the
    // defaults are the live listings; the env overrides stay as an escape hatch for
    // changing a link without a deploy.
    //
    // The App Store link deliberately uses the id-only form instead of
    // `/app/<slug>/id<id>`: Apple resolves by numeric id and ignores the slug, and the
    // current listing slug is `teufit-production`, which would render a stale name in
    // every email. Apple id confirmed via
    // https://itunes.apple.com/lookup?bundleId=br.com.teufit.app&country=br (trackId).
    appStoreUrl: process.env.APP_STORE_URL || 'https://apps.apple.com/br/app/id6809516404',
    playStoreUrl: process.env.PLAY_STORE_URL || 'https://play.google.com/store/apps/details?id=br.com.teufit.app',
  },
  emailVerification: {
    // Open-signup cut-off (ISO instant): unverified accounts created BEFORE it are not refused by
    // emailVerification.required (legacy e-mail/password accounts were never asked to verify).
    enforcedFrom: parseEnforcedFrom(process.env.EMAIL_VERIFICATION_ENFORCED_FROM),
  },
  betaInviteGate: {
    // Emergency kill-switch for the /become-trainer beta gate — set
    // BETA_INVITE_GATE_ENABLED=false to disable without a deploy. Parsed
    // case/whitespace-tolerantly since this is hand-typed into a Railway
    // dashboard; default true preserves today's default-enabled behavior.
    enabled: parseBool(process.env.BETA_INVITE_GATE_ENABLED, true),
    // Allowlist of emails that skip the invite gate entirely (for QA/testing).
    // Comma-separated, normalized to trimmed lowercase. Default: none exempt.
    testerEmails: parseEmailAllowlist(process.env.BETA_TESTER_EMAILS),
  },
  rateLimit: {
    global: {
      max: 100,
      timeWindow: '1 minute',
    },
    globalPerUser: {
      max: 20,
      timeWindow: '1 minute',
    },
    auth: {
      waitlist: {
        max: 20,
        timeWindow: '1 hour',
      },
      // Per IP, loose enough for carrier-grade NAT / gym wifi; the per-account
      // bound is loginPerEmail.
      login: {
        max: 30,
        timeWindow: '1 minute',
      },
      // Keyed by the (normalized) email in the body, on top of login.
      loginPerEmail: {
        max: 10,
        timeWindow: '15 minutes',
      },
      changePassword: {
        max: 5,
        timeWindow: '1 minute',
      },
      forgotPassword: {
        max: 20,
        timeWindow: '1 hour',
      },
      // Keyed by the (normalized) email in the body, on top of forgotPassword.
      forgotPasswordPerEmail: {
        max: 3,
        timeWindow: '1 hour',
      },
      resetPassword: {
        max: 10,
        timeWindow: '1 minute',
      },
      verifyEmail: {
        max: 10,
        timeWindow: '1 minute',
      },
      resendEmailVerification: {
        max: 5,
        timeWindow: '1 hour',
      },
      // Public signup endpoints, IP-keyed. Kept loose enough for carrier-grade
      // NAT (many mobile users behind one IP); the real per-email bounds are the
      // DB-backed code cooldown / daily cap / attempts (src/constants/email-verification.js).
      signup: {
        max: 20,
        timeWindow: '1 hour',
      },
      // POST /auth/signup/direct: creates an account and emails a code per call. It has its
      // own counter, separate from /auth/signup (also bounds the 409 account-existence probe).
      signupDirect: {
        max: 20,
        timeWindow: '1 hour',
      },
      signupVerify: {
        max: 30,
        timeWindow: '15 minutes',
      },
      // Keyed by the (normalized) email in the body, on top of signupVerify.
      signupVerifyPerEmail: {
        max: 10,
        timeWindow: '15 minutes',
      },
      signupResend: {
        max: 10,
        timeWindow: '1 hour',
      },
      // POST /auth/signup/invite: public, the TF- code (~50 bits) is the only
      // gate, so this stays tighter than signupVerify but loose enough for CGNAT.
      signupInvite: {
        max: 20,
        timeWindow: '15 minutes',
      },
    },
    postalCode: {
      max: 10,
      timeWindow: '1 minute',
    },
    // Public (unauthenticated), IP-keyed by default — no keyGenerator override,
    // same as auth.* above.
    invite: {
      preview: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
    user: {
      becomeTrainer: {
        max: 3,
        timeWindow: '1 hour',
      },
      becomeNutritionist: {
        max: 3,
        timeWindow: '1 hour',
      },
      uploadAvatar: {
        max: 5,
        timeWindow: '1 minute',
      },
      redeemInvite: {
        max: 10,
        timeWindow: '1 hour',
      },
      deleteAccount: {
        max: 3,
        timeWindow: '1 hour',
      },
    },
    trainer: {
      inviteStudent: {
        max: 20,
        timeWindow: '1 minute',
      },
      resendStudentInvite: {
        max: 10,
        timeWindow: '1 minute',
      },
      inviteCollaborator: {
        max: 10,
        timeWindow: '1 minute',
      },
      resendCollaboratorInvite: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
    // Public collaborator invite preview: IP-keyed like invite.preview; accept/decline are authenticated.
    collaboratorInvite: {
      preview: {
        max: 10,
        timeWindow: '1 minute',
      },
      answer: {
        max: 20,
        timeWindow: '1 minute',
      },
    },
    feedback: {
      create: { max: 10, timeWindow: '1 hour' },
    },
    import: {
      primecoachingPreview: { max: 3, timeWindow: '1 minute' },
      importStudents: { max: 10, timeWindow: '1 minute' },
      inviteImported: { max: 5, timeWindow: '1 minute' },
    },
    adminManager: { max: 60, timeWindow: '1 minute' },
    nutritionist: {
      invitePatient: {
        max: 20,
        timeWindow: '1 minute',
      },
      resendPatientInvite: {
        max: 10,
        timeWindow: '1 minute',
      },
    },
    platformPlan: {
      checkout: { max: 5, timeWindow: '1 minute' },
      cancel: { max: 5, timeWindow: '1 minute' },
      reactivate: { max: 5, timeWindow: '1 minute' },
      change: { max: 5, timeWindow: '1 minute' },
      portal: { max: 10, timeWindow: '1 minute' },
      activeStudents: { max: 20, timeWindow: '1 minute' },
    },
    exerciseVideo: {
      uploadUrl: { max: 20, timeWindow: '1 minute' },
    },
    studentFeedback: {
      photoUploadUrl: { max: 30, timeWindow: '1 minute' },
    },
  },
};
