# Prod Env Setup — treinoway-service (Railway)

> Status: **not ready**. Prod environment is barely provisioned. Findings from
> inspecting Railway project `treinoway_service` on 2026-07-17. No secrets in
> this file — values redacted intentionally.

## Current state of prod

Railway project: `treinoway_service` (id `fe86126b-2d69-4924-bc29-a98807e37716`).

Environment **production** has only 2 services:
- `treinoway-service` — the backend app. **Zero app env vars set** (only Railway's
  auto-injected `RAILWAY_*`). The "outdated service running" has no app config.
- `treinoway-service-db-prod` — Postgres 17. Healthy. Exposes `DATABASE_URL`,
  `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `PG*`.

Environment **staging** (reference) has: `treinoway-web`, `treinoway-db-staging`,
`treinoway-service-staging`.

## 3 infra blockers (do these FIRST — 8 env vars depend on them)

1. **No S3 bucket in prod.** Staging uploads use a Railway **Bucket** (object
   storage on `t3.storageapi.dev`, bucket `treinoway-staging-vn5qtby`). Prod has
   none → avatar/image upload will break. Create a Railway Bucket for prod, then
   read its 5 creds into `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
   `AWS_DEFAULT_REGION`, `AWS_ENDPOINT_URL`, `AWS_S3_BUCKET_NAME`.
   (Fallback only: `DISABLE_S3_UPLOAD=true` — loses upload feature.)
2. **Backend prod has no domain.** `treinoway-service` has no deployment/domain
   yet → `BACKEND_URL` and `GOOGLE_OAUTH_CALLBACK_URL` can't be finalized until a
   domain is generated.
3. **No web service in prod.** Staging has `treinoway-web`; prod doesn't →
   `FRONTEND_URL` unknown until the prod web is deployed.

## Two bugs carried in staging config — do NOT copy to prod

1. **`SESSION_SECRET` is the placeholder.** Staging uses
   `"your-secret-key-change-this-in-production"` (the value from `.env.example`).
   JWTs are signed with it (`api/server.js:287` — `JWT_SECRET || SESSION_SECRET`,
   and there is no `JWT_SECRET`). Publicly-known secret = forgeable tokens.
   **Prod must generate a fresh secret:** `openssl rand -base64 48`.
2. **Sentry is off in staging.** Staging sets `DSN_ENTRY`, but the code reads
   `process.env.SENTRY_DSN` (`instrument.js:13` → `config.sentry.dsn`). `DSN_ENTRY`
   is read nowhere, so `SENTRY_ENVIRONMENT` / `SENTRY_TRACES_SAMPLE_RATE` do
   nothing there. **Prod must use the var name `SENTRY_DSN`.**

## Env var plan for prod

### Set via Railway reference (confirmed working)
```bash
DATABASE_URL="${{treinoway-service-db-prod.DATABASE_URL}}"
```

### Copy literal from staging (env-agnostic)
`HOST`, `PORT`, `LLM_PROVIDER`, `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS`, `ANTHROPIC_API_KEY`,
`RESEND_API_KEY`.
(AI/Resend keys: reuse works; separate prod keys better for quota isolation — optional.)

### Change for prod (you provide the value)
| Var | Value |
|---|---|
| `NODE_ENV` | `production` |
| `SESSION_SECRET` | **new** `openssl rand -base64 48` (not the placeholder) |
| `FIREBASE_PROJECT_ID` | prod Firebase project (staging: `teufit-staging`) |
| `APPLE_BUNDLE_ID` | `treinoway.com.br.treinoway` (staging: `br.com.teufit.app.stg`) |
| `GOOGLE_OAUTH_CLIENT_ID` | prod OAuth client (or reuse staging's) |
| `SENTRY_DSN` | prod Sentry DSN (var name fix — not `DSN_ENTRY`) |
| `SENTRY_ENVIRONMENT` | `production` (staging: `beta`) |
| `SENTRY_TRACES_SAMPLE_RATE` | `0.1` (staging: `1.0` — prod samples to stay in quota) |
| `FRONTEND_URL` | prod web URL — **blocker #3** |
| `BACKEND_URL` | prod backend URL — **blocker #2** |
| `GOOGLE_OAUTH_CALLBACK_URL` | `<backend-prod>/auth/google/callback` — **blocker #2** |
| `AWS_ACCESS_KEY_ID` | from prod Bucket — **blocker #1** |
| `AWS_SECRET_ACCESS_KEY` | from prod Bucket — **blocker #1** |
| `AWS_DEFAULT_REGION` | from prod Bucket — **blocker #1** |
| `AWS_ENDPOINT_URL` | from prod Bucket — **blocker #1** |
| `AWS_S3_BUCKET_NAME` | from prod Bucket — **blocker #1** |

### Optional: manager (backoffice) read-only client
The `/admin/manager/*` routes use their own small read-only pool (`application_name=teufit-manager`),
so backoffice queries never compete with app traffic for connections. All optional; defaults work with no config.
```bash
ADMIN_DATABASE_URL=<read replica URL>   # default: DATABASE_URL (same primary)
ADMIN_DB_POOL_MAX=2                      # default 2
ADMIN_DB_STATEMENT_TIMEOUT_MS=5000       # default 5000; queries above this (or waiting for a pool connection) return 503 admin.queryTimeout
```
`ADMIN_DATABASE_URL` must NOT point at a transaction-mode PgBouncer: the startup `options`
(read-only, statement timeout) would be silently dropped. Use a direct or session-mode connection.
All 8 manager routes share one rate-limit bucket (60 req/min per client).

### Langfuse (iArnold tracing)

One Langfuse project; the `environment` field separates staging from production. Tracing turns on only when `NODE_ENV` is `staging`/`production` and both keys are set.

| Variable | staging | production |
|---|---|---|
| `LANGFUSE_PUBLIC_KEY` / `LANGFUSE_SECRET_KEY` | keys of the shared project | same keys |
| `LANGFUSE_BASE_URL` | `https://us.cloud.langfuse.com` (US — same jurisdiction as Anthropic; keys must come from a US-region project. Unset = SDK default EU) | same |
| `LANGFUSE_TRACING_ENVIRONMENT` | optional (defaults to `staging`) | optional (defaults to `production`) |
| `LANGFUSE_CONTENT_MODE` | `full` allowed | `masked` (default; never `full` without LGPD sign-off) |

What each `LANGFUSE_CONTENT_MODE` exports:
- `masked`: the student-focus block (anamnesis), student names in the trainer roster and in the active-protocol assignee lines, and e-mail addresses are redacted (REF ids kept). User messages, conversation history, model replies and tool inputs/outputs are exported as is: they can contain student names and free text typed by the trainer. Error status messages carry only error name, status and codes, never the raw message.
- `full`: everything as is, including raw error messages.
- `off`: no input or output is exported (metadata, usage, timings and levels only).

Railway's deployment draining time (`RAILWAY_DEPLOYMENT_DRAINING_SECONDS` / the service draining setting) must be at least 10 s on staging and production, or buffered spans are lost on deploy.

`LANGFUSE_FORCE_LOCAL` is for local debugging only. Check that Railway staging runs `NODE_ENV=staging` before relying on this.

### Do NOT set
- `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` — the app never reads them
  (only `DATABASE_URL`; the `POSTGRES_*` are docker-compose-local only). Staging
  sets them redundantly; skip in prod.
- `JWT_SECRET` — optional, falls back to `SESSION_SECRET`.
- `DISABLE_EMAIL` / `DISABLE_S3_UPLOAD` / `DISABLE_POSTAL_CODE_VALIDATION` — leaving
  them unset keeps email/upload/validation ON (correct for prod).
- `BETA_INVITE_GATE_ENABLED` — leaving it unset keeps the closed-beta invite gate ON
  (default `true`). Decision: prod and staging both keep the gate enabled, so this
  should stay unset in both. If it's ever set explicitly, note it now accepts
  true/false, 1/0, yes/no, on/off, case-insensitive/trimmed (not just the exact
  string `"false"`).
- `ASAAS_API_KEY` / `ASAAS_WEBHOOK_SECRET` / `ASAAS_ENV` — no longer read: billing moved to Stripe.
  `POST /webhooks/asaas` stays and answers 200 to any delivery without reading it; remove the
  webhook at Asaas when convenient.
- `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` — Stripe billing of the trainer platform plan (see
  "Stripe go-live" below). Set **both together** or neither: with `STRIPE_SECRET_KEY` set in prod or
  staging WITHOUT `STRIPE_WEBHOOK_SECRET` the server refuses to boot (intentional —
  `src/helpers/stripe-webhook-helpers.js`). Without `STRIPE_SECRET_KEY` the checkout, change, preview,
  cancel and portal routes answer 404, as with billing off.
- `ENABLE_BRIEFING_CRON` — the daily briefing cron auto-enables when
  `NODE_ENV=production` (`api/server.js:380`). Expect it to run in prod with no var.
- `ENABLE_SUBSCRIPTION_CYCLE_CRON` — the daily subscription-cycle generation cron
  (03:00 America/Sao_Paulo) auto-enables when `NODE_ENV=production`; set `true` to
  run it elsewhere. Idempotent, safe with multiple instances.
- `PLATFORM_BILLING_ENABLED` — platform subscriptions of trainers. In every mode a new trainer
  (signup or `/become-trainer`) starts on FREE with no trial; a trainer invite grants BETA only while
  billing is off for that trainer. Existing TRIALING and BETA rows are kept and still handled (trial end,
  emails, caps). Plans sold: STARTER R$ 19,90, PRO R$ 79,90 (founder R$ 47,90), DIAMOND R$ 149,90 a
  month; PLATINUM was merged into PRO (migration `merge_platinum_into_pro`) and is no longer sold.
  Unset/`false` (default) charges nothing and the
  `/trainer/platform-plan/{checkout,change,change/preview,cancel,portal,catalog,payments,active-students}` routes answer 404.
  Turn it on only after the "Stripe go-live" steps below.
  `admins` (trimmed, any case) turns billing on only for the trainers whose user holds the
  `admin` role in `users.roles` (read from the database on every decision, never from the JWT);
  every other trainer keeps exactly the `false` behaviour (BETA from an invite, the billing-only
  routes answer 404, the billing job skips their rows). **Keep `admins` for the first Stripe
  rollout**: bill the admins end to end with real card charges, then switch to `true`.
  Granting or removing the `admin` role switches billing for that trainer from the next request on.
  Do not remove the role (or go from `admins` to `false`) while that trainer has billed state — a
  trial, a paid plan or a scheduled cancellation: nothing records which regime created it, so the job
  stops ending it and renewals fall into the legacy path (same freeze as switching `true` → `false`).
  Cancel or let it end first.
- `BETA_END_DATE` — ISO instant the beta ends, with offset (e.g. `2027-02-15T23:59:59-03:00`;
  a bare date is read as 00:00 UTC, i.e. 21:00 of the previous day in Brazil). Unset: the
  beta never ends. Only read while `PLATFORM_BILLING_ENABLED` is on (or `admins`, for the admin trainers). Notices go out 45, 30,
  14, 7, 3 and 1 days before it, so set it at least 45 days ahead.
- `FOUNDER_SIGNUP_END_DATE` — ISO instant with offset (same format as `BETA_END_DATE`). Every trainer who signs
  up before it, in any billing mode, may buy their first subscription at the founder price until it. Unset
  (or unparseable): the offer is off and new trainers pay the list price. The date is stored on each trainer at
  signup (`platform_subscriptions.founder_eligible_until`), so changing it later affects only later signups.
  Set it before `PLATFORM_BILLING_ENABLED=true` and before the landing page advertises the discount.
  Trainers who signed up on FREE before it was set and never paid need this one-off manual backfill (put the
  same instant in both places; the column is a UTC `timestamp`, so keep the `AT TIME ZONE 'UTC'` or the offset
  is silently dropped):

  ```sql
  UPDATE platform_subscriptions AS s
  SET founder_eligible_until = TIMESTAMPTZ '2027-02-15T23:59:59-03:00' AT TIME ZONE 'UTC',
      updated_at = now() AT TIME ZONE 'UTC'
  WHERE s.tier = 'FREE'
    AND s.founder_eligible_until IS NULL
    AND s.stripe_subscription_id IS NULL
    AND s.asaas_subscription_id IS NULL
    AND TIMESTAMPTZ '2027-02-15T23:59:59-03:00' > now()
    AND NOT EXISTS (
      SELECT 1 FROM platform_subscription_payments AS p WHERE p.subscription_id = s.id
    );
  ```
- `PLATFORM_TRIAL_DAYS` (14) / `FOUNDER_DISCOUNT_PERCENT` (40) / `FOUNDER_GRACE_DAYS` (30) —
  optional overrides. Changing the discount does not re-price existing subscriptions.
  The founder price is valid only on the trainer's first subscription, for as long as it lives;
  `FOUNDER_GRACE_DAYS` only sets how long the offer of BETA trainers lasts after the beta end and the delay of the first charge.
  `PLATFORM_TRIAL_DAYS` no longer starts any trial (signup is FREE); it is only echoed as
  `trialDays` by `GET /trainer/platform-plan/catalog`.
- `ENABLE_PLATFORM_BILLING_CRON` — the hourly platform-billing job auto-enables when
  `NODE_ENV=production` AND `PLATFORM_BILLING_ENABLED` is `true` or `admins` (in `admins` it only
  acts on the subscriptions of admin trainers); set `true` to run it elsewhere.
  Takes a DB advisory lock, safe with multiple instances.
- Trial daily iArnold message cap (existing trial rows only; 30/day, `platformPlan.aiTrialDailyLimit`) counts today's `ai_interaction_logs`
  rows: keep `AI_INTERACTION_LOG_ENABLED` on and never purge the rows of the current day (America/Sao_Paulo), or the cap stops working.
- Platform-billing alerts: alert on log entries whose `event` is `platform_billing.orphan_payment` (a payment needs a refund)
  (Stripe took a payment no plan holds: check it in the Stripe Dashboard and refund it by hand)
  or `platform_billing.reprice_failed` (an upgrade was undone but the Stripe subscription kept the upgraded price; switch the
  price of the subscription in the Stripe Dashboard by hand, with no proration).
  Also `platform_billing.refund_not_revoked` (guarantee refund accepted but the plan was not removed),
  `platform_billing.subscription_not_deleted` (a revoked plan's Stripe subscription could not be cancelled; cancel it in the
  Stripe Dashboard by hand) and `platform_billing.invoice_not_voided` (an unpaid invoice of an ended subscription may still be
  payable, or its stored charge was not updated; void it in the Stripe Dashboard by hand if it is still open).
  Also `platform_billing.refund_failed` (the bank returned a refund Stripe had already accepted: the money is back in the Stripe
  balance, the payment shows as paid again and the plan stays removed; pay the trainer back by hand). This one also goes to
  Rollbar (when `ROLLBAR_ACCESS_TOKEN` is set) and Sentry (when `SENTRY_DSN` is set).
- `ENABLE_PUSH` — push to the student app (Sunday reminder, Monday result, championship end,
  "Parabenizar"), sent by the 15-minute consistency close job through FCM HTTP v1. Unset/`false`
  (default) sends nothing. Turn it on only with `FIREBASE_PROJECT_ID`, `FCM_CLIENT_EMAIL` and
  `FCM_PRIVATE_KEY` (service account of the Firebase project; `\n` escapes in the key are accepted)
  set and APNs configured in the Firebase console; with it on but without the service account the
  job logs a warning and skips the reminders.
- `CONSISTENCY_REMINDERS_SCOPE` — `all` (default in every environment, AD-078) or `admins`
  (only the students of trainers whose user holds the `admin` role).
- `GIT_COMMIT` — Railway injects at build (falls back to package version).
- `FRONTEND_REDIRECT_URL` — optional, falls back to `FRONTEND_URL`.

## Stripe go-live (trainer platform plan)
Do these once per environment (staging with a test-mode key, prod with the live key), before turning
`PLATFORM_BILLING_ENABLED` on:
1. Deploy with migration `20261228120000_stripe_billing` (additive: Stripe columns and the `stripe_webhook_events` table).
2. Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` together (see above).
3. Dashboard → Developers → Webhooks: add the endpoint `https://<api-host>/webhooks/stripe` with the events
   `checkout.session.completed`, `checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`,
   `customer.subscription.updated`, `customer.subscription.deleted`, `customer.subscription.pending_update_expired`,
   `charge.refunded`, `refund.failed` and `charge.dispute.created`.
   Its signing secret (`whsec_...`) is `STRIPE_WEBHOOK_SECRET`.
4. Run `npm run stripe:sync` once with that environment's `STRIPE_SECRET_KEY` (e.g. `railway run npm run stripe:sync`). It creates
   the 3 products, the 10 prices (lookup keys `teufit_<tier>_<cycle>[_founder]`) and the Billing Portal configuration (card update and
   invoice history only). It is idempotent; re-run it after changing a plan price (a new price takes over the lookup key; existing
   subscriptions keep their price). Running instances cache price ids: after a re-sync they pick up the new prices on the next
   refusal of an archived price (that one request answers 502 and the retry works), or at once on a restart.
5. Dashboard settings:
   - Payment methods: **card only** (Checkout also forces `card`).
   - Billing → Revenue recovery → Smart Retries: a retry window of **at least 1 week**, and **"cancel the subscription"** after the
     final retry (the plan falls to FREE on `customer.subscription.deleted`; the app no longer runs its own past-due grace for Stripe rows).
   - Billing → Customer emails: **on** (failed payment, card update and receipts come from Stripe).
6. Keep `PLATFORM_BILLING_ENABLED=admins` for the first rollout; switch to `true` once an admin went through checkout, upgrade,
   downgrade, cancel, refund and portal with a real card.

## Deploy note: subscription_payments.cycle_index
Migration `20261005120000_add_payment_cycle_index` adds `cycle_index INTEGER NOT NULL`
(no default). Old instances insert payments without it and will fail — deploy the
migration and the new code together, without a rolling overlap of old/new instances
(stop old instances, migrate, start new ones).

## Note: staging has no `GOOGLE_OAUTH_CLIENT_SECRET`
Staging runs with only `GOOGLE_OAUTH_CLIENT_ID` — web Google login goes through
Firebase; `@fastify/oauth2` is the mobile BFF path. Prod can run without the secret
too, unless the Google mobile BFF flow is needed.

## Suggested order for tomorrow
1. Create prod Railway Bucket → fill the 5 `AWS_*`.
2. Generate a domain for `treinoway-service` (prod) → set `BACKEND_URL` +
   `GOOGLE_OAUTH_CALLBACK_URL`.
3. Decide/deploy prod web → set `FRONTEND_URL`.
4. `openssl rand -base64 48` → `SESSION_SECRET`.
5. Prod Sentry DSN → `SENTRY_DSN` (+ `SENTRY_ENVIRONMENT=production`,
   `SENTRY_TRACES_SAMPLE_RATE=0.1`).
6. Prod Firebase project → `FIREBASE_PROJECT_ID`.
7. Copy the env-agnostic set from staging.
8. Run DB migrations against prod DB before first real traffic.

## Handy commands
```bash
railway link --project treinoway_service --environment production
railway variables --service treinoway-service --environment production --kv   # inspect
railway variables --service treinoway-service --environment production --set 'KEY=VALUE'  # set one
```
