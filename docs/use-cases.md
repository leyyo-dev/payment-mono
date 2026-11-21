# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of `common-mono/docs/todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings.

## Payment providers as named connections (2026-11-21)

**Situation.** A bike rental takes payments in Turkey and abroad. Turkish cards go through
Craftgate, whose installments the customers know; cards abroad through Stripe. Each provider has
its own SDK, request shape, statuses and errors; neither shows up in health checks or metrics, and
the code picks the provider by hand.

**In NestJS.** There is no payment module; each provider's SDK is wrapped in a provider written by
hand, with its own error handling and its own idea of an amount.

**What Leyyo offers.** `@leyyo/payment` and its drivers, set up and injected like every Leyyo data
source, with one request shape:

```ts
PaymentCraftgate.configure(PAYMENT_CRAFTGATE_CONFIG); // `main`, PAYMENT_CRAFTGATE_*
PaymentStripe.named('abroad').configure(PAYMENT_STRIPE_ABROAD_CONFIG); // PAYMENT_STRIPE_ABROAD_*

class RentalPayments {
  @InjectPayment() accessor local!: PaymentBase;
  @InjectPayment('abroad') accessor abroad!: PaymentBase;
}
```

**What it brings.**

- A provider changes in the setup, never in the code that takes the payment.
- Every connection has a health check, `payment_operations_total` and
  `payment_operation_duration_seconds` by operation and outcome, hooks on open and close, config
  from the environment.

## A hosted page instead of a card form (2026-11-21)

**Situation.** The rental wants to take cards without being audited for them: a card number that
passes its servers puts them in the scope of PCI DSS, with a yearly assessment, scans and policies.

**In NestJS.** Nothing stops a controller from taking a card number in its body.

**What Leyyo offers.** No operation takes a card number. `checkout` opens the provider's page
(cards, 3-D Secure, Apple Pay, Google Pay, local methods), `create` takes only a token that the
provider's own browser component made, and drivers refuse what looks like card data.

```ts
const { url } = await payment.checkout({
  amount: { value: 45000, currency: 'TRY' }, // 450.00 TRY
  reference: rental.number,
  returnUrl: 'https://velo.example/rentals/return',
});
```

**What it brings.** The rental stays in the smallest scope of PCI DSS (SAQ A); 3-D Secure and SCA
are the provider's work.

## Money without floating point (2026-11-21)

**Situation.** A price of 10.10 EUR multiplied by three in JavaScript is `30.299999999999997`; a
Kuwaiti dinar has three decimals, a yen none; Stripe takes Icelandic króna with two digits that
ISO 4217 does not have.

**In NestJS.** Each provider's SDK takes the amount in its own form (cents for Stripe, a decimal
string for PayPal, a number for Mercado Pago); the conversion is written by hand at each call.

**What Leyyo offers.** Every amount is an integer of minor units with an ISO 4217 code; the base
knows each currency's digits, refuses an unknown code, and gives drivers the exact decimal text.
Each driver rescales to its provider's digits and refuses an amount that does not fit.

**What it brings.** No rounding error reaches a provider, and a wrong currency fails before it
costs anything.

## Safe to repeat (2026-11-21)

**Situation.** A refund call times out. Did the money go back? Calling again might refund twice.

**In NestJS.** Each SDK has its own way (or none) to make a call safe to repeat; most code never
uses it.

**What Leyyo offers.** Every call that changes something carries an idempotency key, the given one
or a new one, sent the way the provider takes it; a failed call's error carries its key.

```ts
try {
  await payment.refund({ paymentId, amount, idempotencyKey: `refund-${claim.id}` });
} catch (e) {
  if (e instanceof PaymentTimeoutError) {
    // The same key: the provider refunds once, whatever happened the first time.
    await payment.refund({ paymentId, amount, idempotencyKey: `refund-${claim.id}` });
  }
}
```

**What it brings.** A retry, by the caller or by a queue, never charges or refunds twice where the
provider supports keys; the READMEs say which do not.

## Webhooks that cannot be forged (2026-11-21)

**Situation.** The rental marks an order paid when its webhook says so. Anyone who finds the
address can post "paid" to it.

**In NestJS.** Each SDK has its own verification helper, often skipped because the framework
parsed the body as JSON before the signature could be checked.

**What Leyyo offers.** `verify({ headers, body })` with the raw body: the provider's signature
compared in constant time, the timestamp within a tolerance, or the provider asked where it signs
nothing; the result is a list of `PaymentEvent`s with the same statuses for every provider.

**What it brings.** Nothing of a notification is trusted before it is verified, and the handler
reads the same event shape whichever provider sent it.

## Tests without an account (2026-11-21)

**Situation.** The rental's tests should take payments, capture and refund them and receive
webhooks, without a sandbox account, a key or the network.

**In NestJS.** Tests mock the SDK by hand, one mock per provider, and the mocks drift from the
real APIs.

**What Leyyo offers.** `PaymentMemory` of `@leyyo/payment/testing`: every operation with the life
of a real payment, idempotency keys, and signed notifications (`notificationOf(id)`) that `verify`
takes.

**What it brings.** The application's payment code is tested in memory; each driver is tested by
the same `paymentSuite` against a fake of its provider.
