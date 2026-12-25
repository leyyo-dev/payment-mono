<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██       ░██░██░██░██
░██          ░██░██
░████████ ░██░██░██░██░████████  ░████████
░██    ░██░██░██░██░██░██    ░██░██    ░██
░██    ░██░██░██░██░██░██    ░██░██    ░██
░███   ░██░██░██░██░██░██    ░██░██   ░███
░██░█████ ░██░██░██░██░██    ░██ ░█████░██
                                       ░██
                                 ░███████

            ░██           ░██
            ░██
 ░███████░████████░██░████░██░████████  ░███████
░██         ░██   ░███    ░██░██    ░██░██    ░██
 ░███████   ░██   ░██     ░██░██    ░██░█████████
       ░██  ░██   ░██     ░██░███   ░██░██
 ░███████    ░████░██     ░██░██░█████  ░███████
                             ░██
                             ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 payment
🟩 billing
🟩 subscription
🟩 stripe
🟩 http
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/billing-stripe

The [Stripe Billing](https://docs.stripe.com/billing) driver of the Leyyo billing area:
subscriptions, a hosted checkout, invoices, the customer portal and signed webhooks, through
`HttpClient` of `@leyyo/http`, without Stripe's SDK. It extends `BillingBase` of `@leyyo/billing`,
so it has the same operations, setup, health check, metrics and errors as every billing driver. The
form encoding, the amounts and the signature check are those of `@leyyo/payment-stripe`, a peer. The
application attaches an http-client provider (`@leyyo/http-fetch`, `@leyyo/http-axios`).

```ts
import { FetchProvider } from '@leyyo/http-fetch';
import { BILLING_STRIPE_CONFIG, BillingStripe } from '@leyyo/billing-stripe';

FetchProvider.create().client({ timeoutMs: 30_000 }).attach();
const billing = BillingStripe.configure(BILLING_STRIPE_CONFIG).attach(); // `main`, BILLING_STRIPE_*

const { url } = await billing.checkout({
  customerId: 'cus_...',
  items: [{ priceId: 'price_...', quantity: 3 }],
  reference: 'account-1001',
  trialDays: 14,
  returnUrl: 'https://velo.example/welcome',
});
```

| Option               | `BILLING_STRIPE_*`     | Default                  | What it is                                                                                                   |
| -------------------- | ---------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `secretKey`          | `SECRET_KEY`           | required                 | the secret key (`sk_...`) or a restricted key (`rk_...`)                                                     |
| `webhookSecret`      | `WEBHOOK_SECRET`       | none                     | the signing secret of the webhook endpoint (`whsec_...`)                                                     |
| `apiVersion`         | `API_VERSION`          | `2026-12-16.endive`      | `Stripe-Version` of every request; make the webhook endpoint with the same version                           |
| `baseUrl`            | `BASE_URL`             | `https://api.stripe.com` | the address of the API (a proxy, a test)                                                                     |
| `insecure`           | `INSECURE_REASON`      | none                     | `{ reason }`: the exception from the transport policy of `@leyyo/core` for an `http://` baseUrl off loopback |
| `callTimeoutMs`      | `CALL_TIMEOUT_MS`      | 1 minute                 | one call; `0` for none                                                                                       |
| `webhookToleranceMs` | `WEBHOOK_TOLERANCE_MS` | 5 minutes                | how old a signed notification may be                                                                         |
| `eager`              | `EAGER`                | off                      | open the connection at start, not on its first operation; `BILLING_EAGER` wins over it                       |

The keys, the version and the address are sealed; the two secrets are `@Secret()`. A key that is no
secret or restricted key stops the connect (`leyyo.billing.stripe.missing-key`); `verify` without
`webhookSecret` is `leyyo.billing.stripe.missing-webhook-secret`. Opening makes no call. The client
sends no correlation id and no baggage.

## Operations

| Operation     | Stripe                                                                           |
| ------------- | -------------------------------------------------------------------------------- |
| `subscribe`   | `POST /v1/subscriptions`                                                         |
| `checkout`    | `POST /v1/checkout/sessions` with `mode=subscription`                            |
| `get`         | `GET /v1/subscriptions/:id`                                                      |
| `list`        | `GET /v1/subscriptions?customer=...&status=all`, up to 10 pages of 100           |
| `change`      | `GET`, then `POST /v1/subscriptions/:id` with the items that differ              |
| `cancel`      | `DELETE /v1/subscriptions/:id`, or `cancel_at_period_end=true`                   |
| `pause`       | `POST /v1/subscriptions/:id/pause` with `type=subscription`                      |
| `resume`      | `GET`, then `POST /v1/subscriptions/:id/resume`, or `cancel_at_period_end=false` |
| `invoices`    | `GET /v1/invoices?subscription=...`                                              |
| `portal`      | `POST /v1/billing_portal/sessions`                                               |
| `recordUsage` | `POST /v1/billing/meter_events`                                                  |
| `verify`      | `Stripe-Signature`, without a call                                               |

Missing: `inline-plans` (make the price in Stripe) and `pause-at-period-end`.

- **Checkout** needs a `returnUrl` (Stripe requires it), else `BillingInvalidError` with the field
  `return-url`. Without a `customerId` Stripe makes a customer.
- **Subscribe** charges the payment method given or the customer's default. When the bank asks for
  a confirmation or the card is declined, the subscription is `incomplete` with the `paymentUrl` of
  its invoice; it ends after 23 hours without a payment.
- **Coupon**: `promo_...` is a promotion code, anything else a coupon's id.
- **Quantity**: `subscribe` sends none when none is given, a checkout
  sends 1; an item with `isMetered: true` gets none in either.
- **Usage**: `meter` is the event name of a Stripe meter that keeps its default payload keys
  (`stripe_customer_id`, `value`). The key is also the `identifier` of the event, which Stripe counts
  once within at least 24 hours: do not send a sum again later than that. `usedAt` may be up to 35
  days old and 5 minutes ahead. Stripe checks the event **after** it answered: a wrong customer, meter
  or value comes as `v1.billing.meter.error_report_triggered` or `v1.billing.meter.no_meter_found` to
  an event destination for thin events, which `verify` does not read. 1000 events a second per
  account, one at a time per customer and meter (`BillingQuotaError` past it).
- **Change** reads the subscription and sends only what differs; when nothing does, nothing is
  sent. `proration`: `now` is `always_invoice`, `next-invoice` `create_prorations`, `none` `none`.
- **Pause** needs a subscription in Stripe's flexible billing mode, and is refused during a trial or
  with a schedule. Unused time becomes a pending invoice item.
- **Resume** of a paused subscription collects the payment first; it stays `paused` when that
  fails. One with a cancel date of its own (`cancel_at`, set elsewhere) is refused with the reason
  `cancel-at`, one that is over with its status.
- **Idempotency**: `Idempotency-Key` on `subscribe`, `checkout`, `change`, `resume` and `recordUsage`; Stripe keeps
  a key for at least 24 hours.
- No retries.

## Statuses

| Subscription         | `BillingStatus` |
| -------------------- | --------------- |
| `incomplete`         | `incomplete`    |
| `incomplete_expired` | `ended`         |
| `trialing`           | `trialing`      |
| `active`             | `active`        |
| `past_due`           | `past-due`      |
| `unpaid`             | `unpaid`        |
| `paused`             | `paused`        |
| `canceled`           | `canceled`      |

Invoices keep Stripe's words: `draft`, `open`, `paid`, `void`, `uncollectible`. A failed payment
leaves an invoice `open`.

## Webhooks

Add an endpoint in Stripe with the version above and these events:

| Event                                                                          | `kind`           |
| ------------------------------------------------------------------------------ | ---------------- |
| `customer.subscription.created`                                                | `created`        |
| `customer.subscription.updated`, `customer.subscription.paused`, `....resumed` | `changed`        |
| `customer.subscription.trial_will_end` (3 days before)                         | `trial-ending`   |
| `customer.subscription.deleted`                                                | `canceled`       |
| `invoice.paid`                                                                 | `invoice-paid`   |
| `invoice.payment_failed`                                                       | `payment-failed` |

An invoice without a subscription and every other event keep `id`, `type` and `occurredAt` only.
The signature is an HMAC over the time and the raw body, compared in constant time; the time must
be within `webhookToleranceMs`.

**Behaviour change (2026-12-24):** Stripe keeps an idempotency key for at least 24 hours. With an `idempotencyKey` of
the caller's own `subscribe` first reads the subscriptions of the customer, and the one with a hash of the key in its
metadata (`subscribe_key`) is answered without a second one. Usage has no such mark: `recordUsage` given `firstTriedAt`
a day after the first try is not sent and fails as `BillingOutcomeUnknownError` with
`reason: 'key-expired'` (payment-t619).

**Behaviour change (2026-12-24):** the subscription of the key is answered only when it was asked for with the same items,
`trialDays` and `coupon`. A hash of them is kept in its metadata (`subscribe_order`) when it is made and never changed, so a
subscription whose items a `change` replaced since then is still found and answered. One without the hash is compared by its items of
today. A difference, or a key not in the first 1000 subscriptions of the customer, is `BillingOutcomeUnknownError` with
`reason: 'unknown-key'`, and nothing is made (payment-t635, payment-t637). The payment method and the `reference` are not
compared.

## Errors

| Stripe                                                                                   | Error                        |
| ---------------------------------------------------------------------------------------- | ---------------------------- |
| `card_error`, 402                                                                        | `BillingDeclinedError`       |
| `resource_missing`, 404                                                                  | `BillingNotFoundError`       |
| `idempotency_error`, 409                                                                 | `BillingConflictError`       |
| `rate_limit`, `lock_timeout`, 429                                                        | `BillingQuotaError`          |
| `api_key_expired`, `secret_key_required`, 401, 403                                       | `BillingAuthenticationError` |
| another 4xx                                                                              | `BillingRejectedError`       |
| a change answered 5xx; the connection broke after it was sent; its answer cannot be read | `BillingOutcomeUnknownError` |
| 502, 503 of a read; Stripe not reached                                                   | `BillingUnavailableError`    |
| the call's time limit                                                                    | `BillingTimeoutError`        |
| another 5xx of a read; an answer of a read without an id or a status                     | `BillingProviderError`       |

Relied on: Stripe's API reference of [subscriptions](https://docs.stripe.com/api/subscriptions),
[Checkout Sessions](https://docs.stripe.com/api/checkout/sessions/create),
[invoices](https://docs.stripe.com/api/invoices) and
[portal sessions](https://docs.stripe.com/api/customer_portal/sessions/create), and
[subscription webhooks](https://docs.stripe.com/billing/subscriptions/webhooks) and
[pausing](https://docs.stripe.com/billing/subscriptions/pause), read on 2026-12-24. Tested against a
fake HTTP server only (payment-t521 to payment-t523 and `billingSuite`); the live test
(payment-t530) runs with a test key in `BILLING_STRIPE_SECRET_KEY` and has not been run yet.
