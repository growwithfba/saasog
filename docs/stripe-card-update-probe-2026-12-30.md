# Stripe: replacing a failed card in-app

**Date:** 2026-12-30
**Question:** Can a member replace a failed card inside BloomEngine and have the unpaid invoice collected on the spot?
**Verdict: GO**, except for subscriptions Stripe has already canceled. Those need a new subscription.
**Re-run with:** `npx tsx scripts/probe-stripe-card-update.ts [path/to/.env.local]` (test mode only)

SDK `stripe@20.4.1`, API version `2026-02-25.clover`. Docs read: invoices/pay, setup_intents/create,
subscriptions overview, save-and-reuse, and the 2025-03-31.basil changelog.

## What test mode showed

| Case | Result |
|---|---|
| Trial ends on a failing card | subscription `past_due`, invoice `open`, `amount_remaining: 3900` |
| New card set as default, invoice not paid | still `past_due`: **changing the default alone restores nothing** |
| Then `invoices.pay` with the new card | invoice `paid`, subscription `active` in the same request |
| Pay it a second time | 400 `Invoice is already paid`, **with no `code`**: re-read the invoice instead of matching text |
| New card saves but the charge declines | `StripeCardError`, 402, `card_declined` + `decline_code`; invoice stays `open`, subscription `past_due` |
| Charge needs 3D Secure | `StripeCardError`, 402, **`invoice_payment_intent_requires_action`**; invoice stays `open` |
| Finish 3D Secure | `expand: ['confirmation_secret']` on the invoice gives the client secret for `stripe.handleNextAction` |
| Set a card on a canceled subscription | 400 `invalid_canceled_subscription_fields` |
| Pay a canceled subscription's open invoice | **takes the money, and the subscription stays `canceled`** |

```json
{ "type": "StripeCardError", "code": "invoice_payment_intent_requires_action", "http": 402 }
{ "confirmation_secret": { "type": "payment_intent", "client_secret": "pi_…_secret_…" } }
```

## What that means for the code

- Check for `canceled` / `incomplete_expired` before anything that can move money.
- Pay with `off_session: false`. The default is `true`, but the member is present and can authenticate.
- `invoice.payment_intent` no longer exists (removed in basil). Use `confirmation_secret`.
- Save the card with `allowed_payment_method_types: ['card']`. The API accepts it, but the SDK 20 types
  don't know it yet, hence the cast. The dashboard default also turns on Link.
- After a decline the SetupIntent is spent, so each new try needs a new one.
- List calls return newest first. The newest open invoice is the one that makes a subscription current.

## Quirks

- Moving `billing_cycle_anchor` to `now` does not create a failed renewal. Ending a trial on
  `pm_card_chargeCustomerFail` does.
- Test mode has a webhook that forwards `invoice.payment_failed` to the CRM. Use test customers with no
  name or email.
- Right after a cancel, the open invoice still reads `auto_advance: true`. Half a minute later it is
  `false` with no next attempt, so an old invoice is not charged to a card added when resubscribing.
- The Payment Element shows a "Bank, $5 back" option through Link even on a card-only SetupIntent.
  `wallets: { link: 'never' }` removes it, and `layout: 'tabs'` shows the card fields without a click.
- After 3D Secure the invoice is already paid, so the follow-up call finds nothing owed.

## Browser run (test mode, real webhook handler, stand-in for Supabase)

| Journey | Result |
|---|---|
| Grace banner, good card | invoice paid, subscription active, access restored, banner gone |
| Lock screen, declined card, then a good one | decline shown, form reset, then paid and active |
| Active member, nothing owed | card swapped, no charge |
| 3D Secure on save and on charge | both approved, paid and active |
| 3D Secure failed on the charge | error shown, form reset, still `past_due` |
| Canceled subscription, new Core plan | one active subscription, no trial, old invoice not charged |
