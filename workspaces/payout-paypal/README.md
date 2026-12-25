<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
                                                                  ░██
                                                                  ░██
░████████  ░██████ ░██    ░██░█████████████  ░███████ ░████████░████████
░██    ░██      ░██░██    ░██░██   ░██   ░██░██    ░██░██    ░██  ░██
░██    ░██ ░███████░██    ░██░██   ░██   ░██░█████████░██    ░██  ░██
░███   ░██░██   ░██░██   ░███░██   ░██   ░██░██       ░██    ░██  ░██
░██░█████  ░█████░██░█████░██░██   ░██   ░██ ░███████ ░██    ░██   ░████
░██                       ░██
░██                 ░███████

                                                    ░██
                                                    ░██
░████████  ░██████ ░██    ░██ ░███████ ░██    ░██░████████
░██    ░██      ░██░██    ░██░██    ░██░██    ░██   ░██
░██    ░██ ░███████░██    ░██░██    ░██░██    ░██   ░██
░███   ░██░██   ░██░██   ░███░██    ░██░██   ░███   ░██
░██░█████  ░█████░██░█████░██ ░███████  ░█████░██    ░████
░██                       ░██
░██                 ░███████

                                                 ░██
                                                 ░██
░████████  ░██████ ░██    ░██░████████  ░██████  ░██
░██    ░██      ░██░██    ░██░██    ░██      ░██ ░██
░██    ░██ ░███████░██    ░██░██    ░██ ░███████ ░██
░███   ░██░██   ░██░██   ░███░███   ░██░██   ░██ ░██
░██░█████  ░█████░██░█████░██░██░█████  ░█████░██░██
░██                       ░██░██
░██                 ░███████ ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 payment
🟩 payout
🟩 paypal
🟩 http
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/payment-payout-paypal

The [PayPal Payouts](https://developer.paypal.com/docs/payouts/) driver of the Leyyo payouts: the
Payouts API v1 through `HttpClient` of `@leyyo/http`, without PayPal's SDK, and its verified
webhooks. It extends `PayoutBase` of `@leyyo/payment-payout`, so it has the same operations,
setup, health check, metrics and errors as every payout driver. The application attaches an
http-client provider (`@leyyo/http-fetch`, `@leyyo/http-axios`).

```ts
import { FetchProvider } from '@leyyo/http-fetch';
import { PAYOUT_PAYPAL_CONFIG, PayoutPaypal } from '@leyyo/payment-payout-paypal';

FetchProvider.create().client({ timeoutMs: 30_000 }).attach();
const payout = PayoutPaypal.configure(PAYOUT_PAYPAL_CONFIG).attach(); // `main`, PAYOUT_PAYPAL_*

const made = await payout.create({
  amount: { value: 1050, currency: 'EUR' },
  recipient: { kind: 'email', value: 'vendor@velo.example' },
  reference: 'W-1001',
  note: 'Rental share',
  idempotencyKey: 'w-1001',
}); // { id: '3TRXJ4Z8XJ8QY', status: 'pending', providerStatus: 'PENDING', ... }
```

| Option          | `PAYOUT_PAYPAL_*` | Default                    | What it is                                                                                                   |
| --------------- | ----------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `clientId`      | `CLIENT_ID`       | required                   | the client id of the REST app (with the Payouts feature)                                                     |
| `clientSecret`  | `CLIENT_SECRET`   | required                   | its secret                                                                                                   |
| `webhookId`     | `WEBHOOK_ID`      | none                       | the id of the app's webhook, for `verify`                                                                    |
| `emailSubject`  | `EMAIL_SUBJECT`   | PayPal's own               | the subject of the e-mail PayPal sends the recipient                                                         |
| `baseUrl`       | `BASE_URL`        | `https://api-m.paypal.com` | the API; `https://api-m.sandbox.paypal.com` for the sandbox                                                  |
| `insecure`      | `INSECURE_REASON` | none                       | `{ reason }`: the exception from the transport policy of `@leyyo/core` for an `http://` baseUrl off loopback |
| `callTimeoutMs` | `CALL_TIMEOUT_MS` | 1 minute                   | one call; also the client's limit; `0` for none                                                              |
| `eager`         | `EAGER`           | off                        | open the connection at start, not on its first operation; `PAYOUT_EAGER` wins over it                        |

All but `callTimeoutMs` and `eager` are sealed; `clientSecret` is `@Secret()`. An empty client id
or secret stops the connect (`leyyo.payout.paypal.missing-credentials`); `verify` without
`webhookId` is `leyyo.payout.paypal.missing-webhook-id`. Opening makes no call: the OAuth token
(client credentials, `POST /v1/oauth2/token`) is taken with the first call and kept until it runs
out. The client sends no correlation id and no baggage. `PAYOUT_PAYPAL_SANDBOX_URL` is exported.

## Operations

| Operation | PayPal                                                                |
| --------- | --------------------------------------------------------------------- |
| `create`  | `POST /v1/payments/payouts`: a batch of one item                      |
| `get`     | `GET /v1/payments/payouts/{payout_batch_id}`: the batch with its item |
| `verify`  | `POST /v1/notifications/verify-webhook-signature`                     |

- **A payout is a batch of one item.** Its `id` is PayPal's `payout_batch_id`: what `create`
  answers, what `get` takes and what an event names as `payoutId`.
- **Recipients**: `email` (`EMAIL`), `phone` (`PHONE`, E.164) and `account-id` (`PAYPAL_ID`, the
  encrypted account number). `bank-account` and `saved` are refused before the call
  (`field: 'recipient'`). The wallet is PayPal's default (`PAYPAL`).
- **Sent**: `sender_batch_header.sender_batch_id` (the idempotency key) and `email_subject`; the
  item's `recipient_type`, `amount` (`currency`, `value` as decimal text), `receiver`,
  `sender_item_id` (the reference) and `note`.
- **Idempotency**: PayPal refuses a `sender_batch_id` it saw in the last 30 days, and the same key
  goes as `PayPal-Request-Id`. After a `PayoutOutcomeUnknownError` or a timeout, repeat `create`
  with the key of the error, never with a new one. PayPal answers a duplicate with an error that
  links the first batch rather than paying again.

**Behaviour change (2026-12-24):** PayPal refuses a `sender_batch_id` for 30 days only. A `create` given
`firstTriedAt` 30 days after the first try is not sent and fails as `PayoutOutcomeUnknownError` with
`reason: 'key-expired'` (payment-t621).

**Behaviour change (2026-12-24):** `create` reads that first batch and answers it, with its status
of now (payment-t545); before, the duplicate was `PayoutRejectedError`, as if no money had gone out.
When the batch cannot be read or PayPal links none, it is `PayoutOutcomeUnknownError`
(`reason: duplicate`, `payoutId` when it is known); when the batch has another amount or reference,
the key belongs to another payout: `PayoutConflictError` with its `payoutId` (payment-t546). PayPal
documents the link but no sample of the error, so the driver looks for it in the whole body.

- **Amounts**: HUF, JPY and TWD go without decimals; a fraction of them is refused
  (`field: 'amount'`). A currency PayPal does not pay out is refused by PayPal
  (`PayoutRejectedError`).
- `create` answers the header of the batch only, so the payout comes back `pending` with the
  amount and the reference that were asked; the fee and the final status come with `get` or a
  webhook.
- No retries.

## Statuses

| Item `transaction_status`          | `PayoutStatus` |
| ---------------------------------- | -------------- |
| `SUCCESS`                          | `succeeded`    |
| `PENDING`, `UNCLAIMED`, `ONHOLD`   | `pending`      |
| `FAILED`, `BLOCKED`                | `failed`       |
| `RETURNED`, `REFUNDED`, `REVERSED` | `returned`     |

`UNCLAIMED` is a recipient without a PayPal account yet: PayPal returns the money after 30 days
(`RETURNED`). Until PayPal lists the item, the batch's `batch_status` tells: `PENDING`,
`PROCESSING` and `SUCCESS` are `pending` (a processed batch says nothing about its item), `DENIED`
is `failed`, `CANCELED` `canceled`. `failure` is the `name` of the item's `errors`
(`RECEIVER_ACCOUNT_INVALID`, ...). A status the driver does not know is `pending`, with PayPal's
own in `providerStatus`.

## Webhooks

Add a webhook to the app with the events `PAYMENT.PAYOUTS-ITEM.SUCCEEDED`, `.FAILED`, `.BLOCKED`,
`.CANCELED`, `.HELD`, `.REFUNDED`, `.RETURNED`, `.UNCLAIMED` and
`PAYMENT.PAYOUTSBATCH.DENIED`; give its id as `webhookId`. Hand the raw body and the headers to
`verify`: PayPal confirms the five `PAYPAL-*` headers, the webhook's id and the event exactly as
it came. An item event has `payoutId` (the item's `payout_batch_id`), `status` (from the item's
`transaction_status`, else from the event's name), `amount`, `reference` and `failure`; a batch
event has `payoutId` and, for `DENIED` and `PROCESSING`, a `status`. Any other event keeps its
`id`, `type` and time only.

PayPal's reference shows no sample body of these events; the driver reads the item event's
resource as the payout item object of the Payouts API (`payout_batch_id`, `transaction_status`,
`payout_item`, `errors`). Read the payout with `get` before acting on an event that lacks a field.

## Errors

| PayPal                                                                                                 | Error                       |
| ------------------------------------------------------------------------------------------------------ | --------------------------- |
| 401, 403; the token refused                                                                            | `PayoutAuthenticationError` |
| 404 (`RESOURCE_NOT_FOUND`)                                                                             | `PayoutNotFoundError`       |
| 409                                                                                                    | `PayoutConflictError`       |
| 429 (`RATE_LIMIT_REACHED`)                                                                             | `PayoutQuotaError`          |
| another 4xx (`INSUFFICIENT_FUNDS`, `VALIDATION_ERROR`, ...)                                            | `PayoutRejectedError`       |
| 502, 503 of a read; PayPal not reached                                                                 | `PayoutUnavailableError`    |
| a `create` answered 500, 502 or 503; the connection broke after it was sent; its answer cannot be read | `PayoutOutcomeUnknownError` |
| 408, 504; the client's or the call's time limit                                                        | `PayoutTimeoutError`        |
| another 5xx (500 of a read); an answer of a read without an id or a status                             | `PayoutProviderError`       |

`reason` is the first `details[].issue`, else the error's `name`.

Relied on: [create batch payout, show payout batch details](https://developer.paypal.com/docs/api/payments.payouts-batch/v1/)
and [payouts webhooks](https://developer.paypal.com/docs/payouts/standard/reference/webhooks/),
read on 2026-12-23. Tested against a fake HTTP server only (payment-t463 to payment-t466, payment-t545, payment-t546); not run
against PayPal's sandbox.
