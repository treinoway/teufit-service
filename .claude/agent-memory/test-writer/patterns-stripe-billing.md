---
name: patterns-stripe-billing
description: Stripe billing test harness — fake client injected via buildServer({ stripe }), in-memory world behind a hoisted db.js mock, signed webhooks; plus gotchas (no Roles.STUDENT, mockReset wipes the fake)
metadata:
  type: feedback
---

Route tests for billing use the in-memory Prisma stand-in `test/helpers/platform-billing-world.js` behind a hoisted `src/db.js` mock, and a Stripe fake from `test/helpers/stripe-billing-fixtures.js` injected as `setupApp({ logger: false, stripe })`.

```js
const hoisted = vi.hoisted(() => ({ world: null }));
vi.mock('../../src/db.js', async () => {
  const { createBillingWorld } = await import('../helpers/platform-billing-world.js');
  hoisted.world = createBillingWorld();
  return { prisma: hoisted.world.prisma };
});
```

**Why:** importing an extra export from the mocked db.js is unreliable. The hoisted holder gives the test `world.row()/insert()` while the app reads the same tables.

**How to apply:**
- `vitest.config.js` has `mockReset: true`. Every `vi.fn` of a fake built in `beforeAll` loses its implementation before each test. Call `stripe.reset()` in `beforeEach`.
- Sign webhooks with the real SDK: `new Stripe(key).webhooks.generateTestHeaderString({ payload, secret })`. It uses `Date.now`, so `vi.useFakeTimers({ toFake: ['Date'] })` is safe.
- The Stripe API in the stripe@23 SDK (2026 "endive"): the period lives on `items.data[0].current_period_*`. An invoice's subscription is at `parent.subscription_details.subscription`, and its payment intent is in `payments.data[].payment.payment_intent`. A charge has no `invoice` field, so map refunds and disputes by payment intent.
- `Roles` has no `STUDENT` (only TRAINER, NUTRITIONIST, ADMIN). Use `roles: []` for a student token.
- The `stripe_webhook_events` table is not reached by `cleanDatabase()` (no foreign key), so E2E files must `deleteMany` it themselves.
- The base `createStripeFake()` has NO `invoices.voidInvoice` and returns `payments` unexpanded-agnostic. Wrap it with `useIncludablePayments()` (test/helpers/stripe-review-fixes-fakes.js) to get `voidInvoice` (refuses non-open invoices with a real `StripeInvalidRequestError`) and includable `payments`. Older tests on the base fake silently pass only while the service swallows void errors.
- To test "X happens before Y" across Stripe and the row, wrap the Stripe method (`getMockImplementation()` + `mockImplementation`) to snapshot `world.row(...)` and other mocks' call counts at call time.
- To simulate the webhook committing during a request, run the real `handleStripeEvent` inside a wrapped `subscriptions.update`.
- Related: [[patterns-unit-mocks]], [[patterns-e2e]].
- Tests for `src/billing/*` modules live in `test/services/` (stripe-prices, stripe-client, stripe-portal), not a `test/billing/` folder.
- `resolvePortalConfigurationId` caches per client in a module WeakMap: build a fresh `createStripeFake()` per test, or the cache leaks between tests.
- To prove a route "touches nothing", wrap the world's prisma in a recording Proxy inside the hoisted `db.js` mock (push each property read to `hoisted.touched`, reset in beforeEach) and walk the Stripe fake for any called `vi.fn` (see test/routes/asaas-webhook-route.test.js).
