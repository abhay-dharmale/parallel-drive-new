# Razorpay Pro — setup (test mode first)

Web checkout for Parallel Drive Pro on the GitHub build: the app
creates an order on the backend, Razorpay Checkout.js collects the
payment on a hosted page, and only the signed webhook grants Pro.
Plans (one payment each, no auto-renew, no trial; days stack):
Trip 3-day ₹79 · Trip 1-week ₹149 · Monthly ₹249 (30 days) ·
Yearly ₹999 (365 days). The partner always rides free.

**Nothing here is live until the env vars below are set.** With no
keys configured, the order endpoint answers 503 and the paywall says
so honestly.

## 1. Database migration (do this first)

Apply `supabase/migrations/20261222_razorpay_payments.sql` in the
Supabase SQL editor (or your usual migration route). It creates
`razorpay_orders` / `razorpay_payments` / `razorpay_refunds`
(RLS on, no client policies) and the two idempotent apply RPCs.
Orders created before this migration would be rejected by the
webhook, so migration goes before env vars.

## 2. Vercel env vars (backend project)

Names only here — values are set by hand in Vercel, never in chat
or code:

| Variable | Value |
|---|---|
| `RAZORPAY_KEY_ID` | Test Key ID (public): `rzp_test_UF7PB7bb8nqbMK` |
| `RAZORPAY_KEY_SECRET` | Test Key Secret from Razorpay dashboard → Settings → API Keys (secret — Vercel only) |
| `RAZORPAY_WEBHOOK_SECRET` | A long random string you invent; same value in the Razorpay webhook config (step 3) |
| `RAZORPAY_ORDERS_ENABLED` | Optional kill switch. `false` stops new orders; existing Pro is honoured. Unset/`true` = on |
| `PRO_GATE_ENFORCED` | Optional. `true` forces the Pro gates on even without webhook secrets |

⚠️ **Enforcement flips automatically:** setting
`RAZORPAY_WEBHOOK_SECRET` (or `PRO_GATE_ENFORCED=true`) turns the
server Pro gates live — YouTube sync and partner grants then
require a real entitlement row, and pre-launch/test-unlock partner
grants stop working. That is intended for launch, but set the
webhook secret only when you are ready for gates to enforce
(test-mode E2E below is exactly that moment).

Redeploy the backend after setting env vars.

## 3. Razorpay dashboard webhook (test mode)

Dashboard (test mode) → Settings → Webhooks → Add new webhook:

- **URL:** `https://parallel-drive-new.vercel.app/api/payments/razorpay/webhook`
- **Secret:** the same value as `RAZORPAY_WEBHOOK_SECRET` in Vercel
- **Events:** `payment.captured`, `payment.failed`, `refund.processed`
  (optionally `order.paid` — handled idempotently if enabled)

## 4. Test-mode E2E (no real money)

Install a build with this PR, then in the app: open the Pro
paywall → pick Trip 3-day → browser opens Razorpay test checkout.

- **Success:** pay with test UPI `success@razorpay` (or Razorpay's
  test card). Browser returns to the app; within seconds the
  paywall shows Pro unlocked (server-verified via webhook).
  Check Supabase: `razorpay_orders.status = paid`,
  `razorpay_payments.status = captured`, `pro_entitlements` row
  with expiry ≈ now + 3 days.
- **Partner free:** start a drive with a second phone — partner
  gets YouTube/Spotify sync without paying.
- **Failure:** test UPI `failure@razorpay` → honest failed state,
  no grant, `razorpay_payments` audit row `failed`.
- **Cancel:** dismiss checkout → cancelled state, nothing charged.
- **Stacking:** buy Trip 1-week while active → expiry extends by
  7 more days from the current expiry, never shortens.
- **Refund:** Razorpay dashboard (test) → Payments → refund the
  test payment → `refund.processed` shortens expiry by the granted
  days; Pro ends if nothing is left.
- **Replay:** dashboard webhook log → resend the same
  `payment.captured` → response `duplicate`, expiry unchanged.
- **Kill switch:** set `RAZORPAY_ORDERS_ENABLED=false`, redeploy →
  paywall purchase answers "paused"; existing Pro keeps working.
  Remove it to re-enable.
- **Restore:** reinstall / clear app data → paywall → Restore
  purchases → server check restores Pro for the same account.

## 5. Go live (after KYC)

Before anything else, while only test keys have ever been used:

- Apply `supabase/migrations/20261228_razorpay_rails.sql`, then deploy
  the backend. It marks every existing order and grant as test, so
  they end when the live key is set. Do not apply it for the first
  time after a live payment.
- Delete the **test mode** webhook in the Razorpay dashboard when you
  switch to live keys.

1. Complete Razorpay KYC/activation (PAN, bank account, business
   type) in the dashboard.
2. Generate **live** API keys; in Vercel replace `RAZORPAY_KEY_ID`
   and `RAZORPAY_KEY_SECRET` with the live pair.
3. Register the same webhook URL in **live** mode with a fresh
   webhook secret; update `RAZORPAY_WEBHOOK_SECRET` to match.
4. Redeploy. Do one real ₹79 self-purchase, verify grant +
   partner unlock, then refund it from the dashboard and verify
   Pro revokes.
5. Keep `RAZORPAY_ORDERS_ENABLED` unset (on). The kill switch is
   your emergency stop for new orders only.

## 6. Notes / hardening checklist (Claude pass)

- Webhook signature: HMAC-SHA256 over the **raw body**,
  timing-safe compare (`backend/src/lib/razorpay.ts`). Secret
  rotation = change both sides together; old-secret deliveries
  will 401 and Razorpay will retry with the new secret only for
  new events — check the webhook log after rotating.
- Idempotency: payment id / refund id primary keys + RPCs; replay
  and `order.paid` + `payment.captured` double-fire grant once.
- Binding: grant requires our order row, exact plan amount in INR,
  and notes user/plan matching the row. Checkout completed by
  someone else still grants the order's user only.
- Refund before capture is recorded and blocks the later grant
  (fail-closed; a partial refund in that rare order would need
  manual support to re-grant).
  Partial refunds shorten pro-rata.
- Expiry stacking in the RPC under row lock; event timestamps
  clamped to now+5min. Grant duration counts from webhook
  processing time, so a delayed webhook does not eat paid days.
- Rate limits: orders 10/min/user, status 60/min/user, checkout
  page 60/min/IP, webhook 120/min/IP.
- Privacy: only Razorpay ids, plan, amounts, status stored — no
  card/UPI ids. Payment rows are exportable for GST/records;
  invoice email is a later add-on.
- Known limits: Monthly/Yearly are prepaid one-payments (no
  auto-renew/trial on web — copy in the paywall says so). Exact
  future-dated trip passes are not implemented: a future start
  date needs a `starts_at` on the entitlement plus reader changes;
  fixed durations + stacking cover trips bought at trip time.
  Refund shortening subtracts the granted days even if a
  RevenueCat grant also exists (arithmetic is fair only when the
  Razorpay days were stacked on top — revisit if both rails sell
  to the same user).
- Checkout page CSP is intentionally permissive (Razorpay
  Checkout.js needs its frames/scripts); the page carries no
  session and only the public Key ID + order id.
