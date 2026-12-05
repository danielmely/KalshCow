# Stripe integration TODO

An existing Checkout Session call was found in [stripe.js](stripe.js) (`checkoutUrl`, called by `POST /api/sub/checkout` in server.js). Only its parameters were updated. It uses Stripe's REST API directly (no SDK), so no new files, routes or webhook code were added.

## Values to Replace

No placeholder values remain. `mode`, `success_url`, `cancel_url` and `line_items` already hold real values and were left as they were.

| Field | Current value |
|-------|---------------|
| mode | subscription |
| success_url | `<origin>/?paid=1` |
| cancel_url | `<origin>/` |
| line_items | $4.99 USD monthly, built with `price_data` (no Price ID needed) |

## Configured Parameters

Set from Checkout Studio in [stripe.js](stripe.js):

| Parameter | Value |
|-----------|-------|
| ui_mode | hosted_page |
| billing_address_collection | auto |
| phone_number_collection.enabled | false |
| automatic_tax.enabled | false |
| allow_promotion_codes | false |
| payment_method_collection | always (subscription mode only) |
| submit_type | auto |
| integration_identifier | hosted_web_0002 |
| origin_context | web |

Nothing was removed.

## Version note

There is no Stripe SDK to read a version from, so `ui_mode` defaults to `hosted_page`. If Stripe rejects it with an "invalid ui_mode" error, your account's API version is older than the one that supports `hosted_page`; use `hosted` instead, or upgrade the API version in the Stripe Dashboard (Developers).

## Setup

- Railway variables: `STRIPE_SECRET_KEY` (sk_test_ for testing, sk_live_ for real), `STRIPE_WEBHOOK_SECRET` (whsec_ from the webhook endpoint).
- Webhook endpoint: `<your domain>/api/stripe/webhook`; send subscription events (and checkout.session.completed) to it.
- Turn on the Customer Portal in Stripe (Settings, Billing, Customer portal).
- Test card: 4242 4242 4242 4242, any future expiry, any CVC.

Resources: https://support.stripe.com and https://docs.stripe.com/mcp
