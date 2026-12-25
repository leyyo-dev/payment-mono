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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 payment
🟩 billing
🟩 subscription
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental, no stability promise yet.

# @leyyo/billing

Subscriptions and billing for the Leyyo platform: a customer subscribes to the prices of a
provider, on the server or on the provider's page, and the application reads, changes, pauses and
cancels the subscription through one contract, as named connections in the DI layer. `BillingBase`
is what every billing driver extends; it has the setup, the pool (`billings`), the host, the request
checks, the errors, the metrics and the health check of a Leyyo data source area (`billing`).

**The provider owns the state.** Prices, renewals, retries of a failed payment, invoices and taxes
are its business: name the prices by the provider's ids. Leyyo keeps no subscription, renews
nothing and syncs no catalog; it stores nothing of a notification either. One-off payments are
`@leyyo/payment`.

| Driver                  | Provider             | In short                                                                     |
| ----------------------- | -------------------- | ---------------------------------------------------------------------------- |
| `@leyyo/billing-stripe` | Stripe Billing       | everything but a pause at the period's end                                   |
| `@leyyo/billing-paddle` | Paddle Billing       | a merchant of record: the customer subscribes on its checkout only           |
| `@leyyo/billing-mollie` | Mollie subscriptions | one plan given with the request, charged on a mandate; no checkout or portal |

```ts
import { billings } from '@leyyo/billing';
import { BILLING_STRIPE_CONFIG, BillingStripe } from '@leyyo/billing-stripe';

BillingStripe.configure(BILLING_STRIPE_CONFIG); // `main`, BILLING_STRIPE_*

const billing = billings.get();
const { url } = await billing.checkout({
  customerId: 'cus_...',
  items: [{ priceId: 'price_...', quantity: 3 }],
  reference: 'account-1001', // comes back in every answer and notification
  trialDays: 14,
  returnUrl: 'https://velo.example/welcome',
}); // send the customer to `url`

const [event] = await billing.verify({ headers, body: rawBody });
// { kind: 'created', subscriptionId, status: 'trialing', reference: 'account-1001', ... }
```

In a class of the DI layer: `@InjectBilling() private readonly billing: BillingBase` (a name for
another connection). `BillingHost` connects the eager connections at start, closes all at stop and
registers a health check `billing-<name>` per connection.

## Operations

| Operation              | What it does                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------- |
| `subscribe(request)`   | subscribes a customer whose payment method the provider has; answers the subscription           |
| `checkout(request)`    | opens the provider's page where the customer subscribes; answers its `id` and `url`             |
| `get(subscriptionId)`  | reads a subscription                                                                            |
| `list(customerId)`     | the subscriptions of a customer, ended ones too where the provider lists them; at most 1000     |
| `change(request)`      | replaces what is billed: `items` is every item after the change                                 |
| `cancel(request)`      | ends it `at: 'now'` or `at: 'period-end'`; `now` cannot be taken back                           |
| `pause(request)`       | stops it `at: 'now'` or `at: 'period-end'`                                                      |
| `resume(request)`      | starts a paused one again, or takes back a scheduled cancel; one that runs is answered as it is |
| `invoices(request)`    | its newest invoices (`limit` 1 to 100, 20 when missing)                                         |
| `portal(request)`      | a link to the provider's page where the customer manages cards, invoices and subscriptions      |
| `recordUsage(request)` | tells the provider what a customer used, for a price billed by it                               |
| `verify(notification)` | verifies a webhook of the provider (raw body and headers) and maps its events                   |

What the providers lack is in `features`; ask with `billing.supports('pause')`. An operation or a
part of a request without its feature is `BillingUnsupportedError` before any call, never dropped.

| Feature                                                         | Stripe | Paddle | Mollie |
| --------------------------------------------------------------- | :----: | :----: | :----: |
| `subscribe`                                                     |   ✓    |   ·    |   ✓    |
| `checkout`                                                      |   ✓    |   ✓    |   ·    |
| `get`, `list`, `change`, `cancel` (`now`), `invoices`, `verify` |   ✓    |   ✓    |   ✓    |
| `cancel-at-period-end`                                          |   ✓    |   ✓    |   ·    |
| `resume`                                                        |   ✓    |   ✓    |   ·    |
| `pause`, `pause-now`                                            |   ✓    |   ✓    |   ·    |
| `pause-at-period-end`                                           |   ·    |   ✓    |   ·    |
| `portal`                                                        |   ✓    |   ✓    |   ·    |
| `price-ids`                                                     |   ✓    |   ✓    |   ·    |
| `inline-plans`                                                  |   ·    |   ·    |   ✓    |
| `several-items`, `quantities`                                   |   ✓    |   ✓    |   ·    |
| `record-usage`, `metered-prices`                                |   ✓    |   ·    |   ·    |
| `trial` (`trialDays`)                                           |   ✓    |   ·    |   ✓    |
| `coupon`                                                        |   ✓    |   ✓    |   ·    |
| `proration`                                                     |   ✓    |   ✓    |   ·    |

`subscribe` and `checkout` take:

| Field                    | What it is                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| `customerId`             | the provider's id of the customer (`saveCustomer` of `@leyyo/payment`); optional for `checkout`        |
| `items`                  | 1 to 20 of `{ priceId, quantity }`, no price twice; or `{ plan }` for a provider without a catalog     |
| `reference`              | the application's own id (an account), up to 64 characters; it comes back in answers and notifications |
| `trialDays`              | days before the first payment, 1 to 730                                                                |
| `coupon`                 | the provider's id of a coupon or a discount                                                            |
| `paymentMethod`          | `subscribe`: a saved payment method; the customer's default when missing                               |
| `returnUrl`, `cancelUrl` | `checkout`: where the customer comes back to; `https://`, or `http://` on localhost                    |
| `idempotencyKey`         | 1 to 64 of `A-Z a-z 0-9 . _ : -`; a UUID is generated when missing                                     |

A `plan` is `{ name, amount: { value, currency }, interval: { unit, count } }`, `unit` one of `day`,
`week`, `month`, `year`. In `change`, a price that stays keeps its quantity when none is given; an
item left out is removed. `proration` says how the rest of the period is billed: `now`,
`next-invoice` (the default where the provider prorates) or `none`.

**Prices billed by usage.** Name such a price with `isMetered: true` and no `quantity`, then tell the
provider what was used:

```ts
await billing.recordUsage({
  customerId: 'cus_...',
  meter: 'api_calls', // the provider's name of what is counted
  value: 1200, // above 0, at most 6 decimals
  idempotencyKey: `usage:${accountId}:${hour}`, // telling it again counts once
});
```

Add the calls up in the application (per hour, per day) and send the sum: one request per use meets
the provider's rate limit, and a lost one is money. Give a key of your own, as a generated one
changes with every call. A provider may check the usage only after it answered; watch its
notification for refused usage (payment-t535, payment-t536).

## Statuses

`BillingStatus`, with the provider's own word in `providerStatus`:

| Status       | What it means                                                            | Give access? |
| ------------ | ------------------------------------------------------------------------ | ------------ |
| `incomplete` | made, its first payment not done; also a status the driver does not know | no           |
| `trialing`   | in its trial                                                             | yes          |
| `active`     | paid; with `endsAt` it ends then                                         | yes          |
| `past-due`   | a renewal failed, the provider tries again                               | your choice  |
| `unpaid`     | the provider gave up on a payment, the subscription still exists         | no           |
| `paused`     | bills nothing until it is resumed                                        | no           |
| `canceled`   | ended by a cancel                                                        | no           |
| `ended`      | ran out, or its first payment never came                                 | no           |

`paymentUrl` is the provider's page where the customer pays what is open, where it has one.

## Notifications

`verify` answers `BillingEvent`s. `kind` is one literal over all providers: `created`, `changed`,
`trial-ending`, `payment-failed`, `invoice-paid`, `canceled`; it is missing for an event there is
nothing to do about (the `type` stays the provider's). `status` is there when the event carries
the subscription.

```ts
for (const event of await billing.verify({ headers, body: rawBody })) {
  if (event.kind !== undefined && event.subscriptionId !== undefined) {
    const now = await billing.get(event.subscriptionId);
    await accounts.setPlan(now.reference, now.status, now.currentPeriodEnd);
  }
}
```

- On `@leyyo/server`, `@BillingWebhook` of `@leyyo/payment-http/billing` does it for a route.
  Elsewhere hand over the raw body, before any parser touched it.
- Providers deliver an event more than once and in any order: read the subscription with `get`
  rather than trust the order, and drop an `id` you have seen.
- Answer an error of `verify` other than `BillingSignatureError` with a 5xx, so the provider sends
  the event again.

## Billing once

A call that changes something is never retried by the driver (payment-t519). `idempotentOperations` of a
connection lists the operations whose provider takes a key: `subscribe`, `checkout`, `change`,
`resume` and `record-usage` for Stripe, `subscribe` for Mollie, none for Paddle. The error of such a call carries the
`idempotencyKey` it used (also a generated one); repeat the call with that key.

A provider keeps a key for a time only. A repeat that may come late gives `firstTriedAt`, when the call
was first tried: after `keyLifetimesMs` of the connection it is not sent and fails as
`BillingOutcomeUnknownError` with `reason: 'key-expired'`. Where the provider keeps a mark of the key, the driver
looks for the first one instead (see its README).

**Behaviour change (2026-12-24):** a `firstTriedAt` more than a minute in the future is refused
(`BillingInvalidError`, field `first-tried-at`), since it would hide the age of the key; where the provider keeps no keys
(a lifetime of 0) a call with `firstTriedAt` is always `key-expired` (payment-t625).

- `BillingOutcomeUnknownError`: the provider failed on its side, the connection broke, or the answer
  cannot be read (`reason: 'unreadable-answer'`). It may have been done: repeat with the key, or read the subscription first
  where there is none.
- `BillingTimeoutError`: the same, by `callTimeoutMs`.

**Behaviour change (2026-12-24):** a change is told as failed or not sent only when that is certain.
An answer that cannot be read and a broken connection without a known code were
`BillingProviderError` and `BillingUnavailableError`; they are `BillingOutcomeUnknownError` now
(payment-t572).

**Behaviour change (2026-12-24):** the read a `change` or a `resume` makes before it sends anything
(Paddle, Stripe) is no part of the change: its failure is the read's own error, never
`BillingOutcomeUnknownError`. A driver wraps it in `readFirst(op, read)`.

## Errors

| Error                        | Status | When                                                                         |
| ---------------------------- | ------ | ---------------------------------------------------------------------------- |
| `BillingInvalidError`        | 400    | the request was refused before any call; `field` says which part             |
| `BillingSignatureError`      | 401    | a notification that does not verify; `reason`                                |
| `BillingDeclinedError`       | 402    | the customer's payment method was declined                                   |
| `BillingNotFoundError`       | 404    | the provider knows no such subscription, customer or price                   |
| `BillingConflictError`       | 409    | the key was used for another request, or another call changes the same thing |
| `BillingRejectedError`       | 422    | the provider refused the request; `reason`                                   |
| `BillingQuotaError`          | 429    | the provider's rate limit                                                    |
| `BillingAuthenticationError` | 500    | the provider refused the credentials (a setup problem, never the user's)     |
| `BillingUnsupportedError`    | 501    | the provider has no such operation or part; `feature`                        |
| `BillingProviderError`       | 502    | the provider failed, or answered what cannot be read                         |
| `BillingOutcomeUnknownError` | 502    | a change that may or may not have been made                                  |
| `BillingUnavailableError`    | 503    | the provider cannot be reached                                               |
| `BillingTimeoutError`        | 504    | a call ran out of time                                                       |

Every error carries `connection`, `driver` and `op`, and the provider's own code as `reason` where
it has one. Their texts are in `src/assets/i18n/en.json`.

## Options, metrics

Every driver takes `callTimeoutMs` (1 minute; `0` for none), `webhookToleranceMs` (how old a signed
notification may be; 5 minutes unless the driver says otherwise), `eager` (off: the connection opens
on its first operation; `BILLING_EAGER` wins over it for all) and `insecure: { reason }` (the
exception from the transport policy of `@leyyo/core` for an `http://` address off loopback).

`billing_operations_total` and `billing_operation_duration_seconds`, with the labels `connection`,
`op` and `outcome`; never an amount, a reference or a customer (payment-t513).

**Behaviour change (2026-12-24):** a connection attached after the bootstrap hook (inside another
hook, or while the application runs) is taken in as it is attached: its first call opens it
(payment-t564). Before, nothing opened it and every call failed as unavailable. A shared first open that
runs into `CONNECTIONS_OPEN_TIMEOUT_MS` ends at once, so the next call opens again (payment-t551).

## Testing

`BillingMemory` of `@leyyo/billing/testing` is a connection without a provider, with every feature:

```ts
import { BillingMemory } from '@leyyo/billing/testing';

const billing = BillingMemory.configure({}).attach();
const { id } = await billing.checkout(request);
const made = billing.complete(id); // what the customer does on the page
billing.move(made.id, 'past-due'); // what the provider would do
const [event] = await billing.verify(billing.notificationOf(made.id, 'payment-failed'));
```

`bill(id, amount, isPaid)` adds an invoice, `failNext(error)` fails the next operation, `records`
and `usages` list what is there. No time passes in it: nothing is renewed. A driver runs `billingSuite` of
`@leyyo/payment-testing/billing`.
