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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 payment
🟩 payout
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/payment-payout

Payouts to third parties for the Leyyo platform: money sent from the business's balance at a
provider to a recipient (a vendor, a driver, a seller, a customer's cashback), as named connections
in the DI layer. `PayoutBase` is what every payout driver extends; it has the setup, the pool
(`payouts`), the host, the request checks, the errors, the metrics and the health check of a Leyyo
data source area (`payout`). Settling the business's own balance to its own bank account (Stripe
payouts) is not a payout in this sense and is not here.

| Driver                           | Provider       | Recipients                               |
| -------------------------------- | -------------- | ---------------------------------------- |
| `@leyyo/payment-payout-paypal`   | PayPal Payouts | `email`, `phone`, `account-id`           |
| `@leyyo/payment-payout-razorpay` | RazorpayX      | `saved` (a fund account), `bank-account` |

```ts
import { payouts } from '@leyyo/payment-payout';
import { PAYOUT_PAYPAL_CONFIG, PayoutPaypal } from '@leyyo/payment-payout-paypal';

PayoutPaypal.configure(PAYOUT_PAYPAL_CONFIG); // `main`, PAYOUT_PAYPAL_*

const payout = payouts.get();
const made = await payout.create({
  amount: { value: 1050, currency: 'EUR' }, // minor units of ISO 4217
  recipient: { kind: 'email', value: 'vendor@velo.example' },
  reference: 'W-1001',
  idempotencyKey: 'w-1001',
});
const now = await payout.get(made.id); // { id, status: 'succeeded', providerStatus, amount, fee, reference }
```

In a class of the DI layer: `@InjectPayout() private readonly payout: PayoutBase` (a name for
another connection). `PayoutHost` connects the eager connections at start, closes all at stop and
registers a health check `payout-<name>` per connection.

## Operations

| Operation              | What it does                                                                   |
| ---------------------- | ------------------------------------------------------------------------------ |
| `create(request)`      | sends one payout to one recipient; answers the payout, usually still `pending` |
| `get(payoutId)`        | reads where the payout stands                                                  |
| `verify(notification)` | verifies a webhook of the provider (raw body and headers) and maps its events  |

There is no cancel: PayPal cancels only an unclaimed item, RazorpayX only a queued or scheduled
payout; use `native` (the driver's `HttpClient`) for it.

The request of `create`:

| Field            | What it is                                                                                           |
| ---------------- | ---------------------------------------------------------------------------------------------------- |
| `amount`         | `{ value, currency }`: a positive integer of minor units and an ISO 4217 code                        |
| `recipient`      | `{ kind, ... }`, see below; a kind the driver does not pay is refused before the call                |
| `reference`      | the application's own id of the payout: 1 to 40 of `A-Z a-z 0-9 . _ : -`                             |
| `note`           | a text for the recipient, up to 255 characters; a driver may allow less                              |
| `idempotencyKey` | 4 to 36 of `A-Z a-z 0-9 _ -`; a UUID is generated when missing. The provider pays a key at most once |

| `recipient.kind` | Fields                              | What it is                                                    |
| ---------------- | ----------------------------------- | ------------------------------------------------------------- |
| `email`          | `value`                             | the e-mail address of the recipient's account at the provider |
| `phone`          | `value`                             | the phone number in E.164 (`+12025550142`)                    |
| `account-id`     | `value`                             | the provider's own id of the recipient's account              |
| `bank-account`   | `name`, `accountNumber`, `bankCode` | a bank account: its holder, its number and the bank's code    |
| `saved`          | `value`                             | a recipient saved at the provider before, by its id there     |

`PayoutStatus`: `pending` (on its way; also waiting for the recipient or a review), `succeeded`,
`failed`, `canceled`, `returned` (the money came back after it was sent). `providerStatus` keeps
the provider's own word; `failure` its reason when the payout did not arrive.

## Paying once

A payout moves money out, so a call is never retried by the driver. An error of `create` carries
the `idempotencyKey` it used (also a generated one) in its params; repeat the call with that key
and the provider answers the first payout instead of paying twice.

A provider keeps a key for a time only. A repeat that may come late gives `firstTriedAt`, when the call
was first tried: after `keyLifetimesMs` of the connection it is not sent and fails as
`PayoutOutcomeUnknownError` with `reason: 'key-expired'`. Where the provider keeps a mark of the key, the driver
looks for the first one instead (see its README).

**Behaviour change (2026-12-24):** a `firstTriedAt` more than a minute in the future is refused
(`PayoutInvalidError`, field `first-tried-at`), since it would hide the age of the key; where the provider keeps no keys
(a lifetime of 0) a call with `firstTriedAt` is always `key-expired` (payment-t626).

- `PayoutOutcomeUnknownError`: the provider failed on its side, the connection broke, or the answer
  cannot be read (`reason: 'unreadable-answer'`). The payout may have been made: repeat with the same key, or
  wait for the webhook. Never create a new key for it.
- `PayoutTimeoutError`: the same, by `callTimeoutMs`.
- `PayoutUnavailableError` on a `create`: the provider was not reached; nothing was sent.

**Behaviour change (2026-12-24):** a `create` is told as failed or not sent only when that is certain.
An answer that cannot be read and a broken connection without a known code were
`PayoutProviderError` and `PayoutUnavailableError`; they are `PayoutOutcomeUnknownError` now
(payment-t571).

## Errors

| Error                       | Status | When                                                                     |
| --------------------------- | ------ | ------------------------------------------------------------------------ |
| `PayoutInvalidError`        | 400    | the request was refused before any call; `field` says which part         |
| `PayoutSignatureError`      | 401    | a notification that does not verify; `reason`                            |
| `PayoutNotFoundError`       | 404    | the provider knows no such payout                                        |
| `PayoutConflictError`       | 409    | the key was used for another request, or the payout is in another state  |
| `PayoutRejectedError`       | 422    | the provider refused the payout (balance, limits, the recipient)         |
| `PayoutQuotaError`          | 429    | the provider's rate limit                                                |
| `PayoutAuthenticationError` | none   | the provider refused the credentials (a setup problem, never the user's) |
| `PayoutProviderError`       | 502    | the provider failed, or answered what cannot be read                     |
| `PayoutOutcomeUnknownError` | 502    | a `create` that may or may not have been made                            |
| `PayoutUnavailableError`    | 503    | the provider cannot be reached                                           |
| `PayoutTimeoutError`        | 504    | a call ran out of time                                                   |

Every error carries `connection`, `driver` and `op`, the provider's own code as `reason` where it
has one, and never the recipient. Their texts are in `src/assets/i18n/en.json`.

## Options, metrics

Every driver takes `callTimeoutMs` (1 minute; `0` for none), `eager` (off: the connection opens on
its first operation; `PAYOUT_EAGER` wins over it for all) and `insecure: { reason }` (the
exception from the transport policy of `@leyyo/core` for an `http://` address off loopback).

`payout_operations_total` and `payout_operation_duration_seconds`, with the labels `connection`,
`op` (`create`, `get`, `verify`) and `outcome`; never an amount, a reference or a recipient.

**Behaviour change (2026-12-24):** a connection attached after the bootstrap hook (inside another
hook, or while the application runs) is taken in as it is attached: its first call opens it
(payment-t565). Before, nothing opened it and every call failed as unavailable. A shared first open that
runs into `CONNECTIONS_OPEN_TIMEOUT_MS` ends at once, so the next call opens again (payment-t550).

## Testing

`PayoutMemory` of `@leyyo/payment-payout/testing` is a connection without a provider: it takes
every kind of recipient, pays a key once, and lets a test move a payout on.

```ts
import { PayoutMemory } from '@leyyo/payment-payout/testing';

const payout = PayoutMemory.configure({}).attach();
const made = await payout.create(request);
payout.settle(made.id, 'succeeded');
const [event] = await payout.verify(payout.notificationOf(made.id)); // { type: 'payout.succeeded', ... }
```

`failNext(error)` fails the next operation, `records` lists what was asked.
