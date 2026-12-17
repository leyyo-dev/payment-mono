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
  @InjectPayment()
  accessor local!: PaymentBase;
  @InjectPayment('abroad')
  accessor abroad!: PaymentBase;
}
```

**What it brings.**

- A provider changes in the setup, never in the code that takes the payment.
- Every connection has a health check, `payment_operations_total` and
  `payment_operation_duration_seconds` by operation and outcome, hooks on open and close, config
  from the environment.

**payment-u31** payment-t92, payment-t101, payment-t95, payment-t91

**payment-e272** payment-t93, payment-t94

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

**payment-u32** payment-t245, payment-t46, payment-t195, payment-t131, payment-t173, payment-t174

**payment-e273** payment-t257, payment-t258, payment-t58, payment-t70

**payment-d274** payment-t123, payment-t136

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

**payment-u33** payment-t107, payment-t108, payment-t85

**payment-e275** payment-t246, payment-t48, payment-t196, payment-t211

**payment-d276** payment-t86, payment-t163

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

**payment-u34** payment-t98, payment-t84, payment-t244, payment-t195, payment-t223

**payment-e277** payment-t90, payment-t111, payment-t62, payment-t213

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

**payment-u35** payment-t250, payment-t51, payment-t201, payment-t178, payment-t179, payment-t215

**payment-e278** payment-t251, payment-t189, payment-t166, payment-t263, payment-t264, payment-t138, payment-t216

**payment-d279** payment-t238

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

**payment-u36** payment-t96, payment-t97, payment-t99

**payment-e280** payment-t100

## Authorize now, capture when the bike comes back (2026-11-21)

**Situation.** A rental holds 450.00 TRY when the bike leaves and takes only what the ride cost
when it comes back; a cancelled booking releases the hold. Each provider calls it differently
(a manual capture, an `AUTHORIZE` intent, a post-auth, a void), and some capture only in full.

**In NestJS.** Each SDK's own two-step flow, written per provider.

**What Leyyo offers.** `create` or `checkout` with a manual capture, then `capture(paymentId,
amount?)` for all or a part and `cancel(paymentId)` to release the hold, the same calls for every
driver. A driver whose provider cannot capture a part refuses the amount before the call; a
driver without captures answers the manual capture with `PaymentUnsupportedError`.

**What it brings.**

- The rental flow is written once; the provider's two-step dance stays in the driver.
- A partial capture the provider cannot do fails at once, not after the customer left.

**payment-u37** payment-t247, payment-t112, payment-t197, payment-t199, payment-t133, payment-t164

**payment-e281** payment-t198, payment-t222

**payment-d282** payment-t87

## Partial refunds (2026-11-21)

**Situation.** A ride is cut short by a flat tyre and the customer gets 120.00 TRY back; a week
later the rest is refunded. Some providers refund a basket line by line, others only what is left,
and a few refund a multi-item payment only through its transactions.

**In NestJS.** Each SDK's refund call, with the provider's own rules about what can be refunded
found in production.

**What Leyyo offers.** `refund({ paymentId, amount? })`: with an amount a part, without one what is
left. The driver reads what is left first where the provider needs the amount, refunds through the
transactions or the lines where the provider works so, and refuses what it cannot do before the
call.

**What it brings.**

- One call for every partial refund; the result carries the refunds made so far.
- A refund the provider cannot do fails with `PaymentInvalidError` instead of a half-done refund.

**payment-u38** payment-t47, payment-t134, payment-t234, payment-t186, payment-t176

**payment-e283** payment-t147, payment-t212, payment-t259

**payment-d284** payment-t214

## Why a card was declined (2026-11-21)

**Situation.** A customer's payment fails. Support needs to know whether the card had no funds,
was expired or was flagged as fraud; each provider puts it elsewhere (a decline code, a code
above 10000, an error group), and some answer a failure with HTTP 200.

**In NestJS.** The SDK's error object is logged and read by hand; the code that shows a message
to the customer parses each provider's shape.

**What Leyyo offers.** A refused card is `PaymentDeclinedError` (402) for every driver, with the
provider's own code as its `reason` param (`insufficient_funds`), and the other failures map to
the same classes by the provider's codes first, then the status.

```ts
catch (e) {
  if (e instanceof PaymentDeclinedError) await this.notify(rental, e.params.reason);
}
```

**What it brings.**

- One `catch` for every provider; the reason is there for support and the customer's message.
- A failure inside a 200 answer is still an error, never a success.

**payment-u39** payment-t254, payment-t55, payment-t49, payment-t142, payment-t155, payment-t205

**payment-e285** payment-t115, payment-t152, payment-t139

## One set of statuses for every provider (2026-11-21)

**Situation.** The rental's back office lists payments: waiting for 3-D Secure, paid, partly
refunded, failed. Stripe has `requires_action`, PayPal `APPROVED`, iyzico its own words, WeChat
Pay its trade states.

**In NestJS.** Each provider's statuses are mapped by hand in every screen that shows them.

**What Leyyo offers.** `get(paymentId)` answers one `PaymentStatus` literal for every provider,
with the captured and refunded amounts and the refunds of the payment, read from the provider's
payment, its charges and its refunds.

**What it brings.**

- One status column, one filter and one translation of the statuses in the back office.

**payment-u40** payment-t248, payment-t200, payment-t148, payment-t135, payment-t122

**payment-e286** payment-t260, payment-t235, payment-t61

## Signatures checked against the vendor's own SDK (2026-11-21)

**Situation.** iyzico, WeChat Pay and Amazon Pay sign each request with their own schemes
(IYZWSv2, SHA256withRSA, RSASSA-PSS) and sign their answers too; WeChat Pay encrypts its
notifications. A signature that differs in one byte fails every payment.

**In NestJS.** The vendor SDK of each, with its own HTTP stack and retries.

**What Leyyo offers.** The drivers sign through `HttpClient` on `node:crypto`; their tests hold the
examples of each vendor's own SDK and docs, so the signature equals the vendor's. An answer whose
signature does not match is refused, never read.

**What it brings.**

- One HTTP stack, one timeout and one error mapping, without the SDKs.
- A forged or changed answer never marks a payment paid.

**payment-u41** payment-t156, payment-t157, payment-t158, payment-t269, payment-t270, payment-t271, payment-t68, payment-t69

**payment-e287** payment-t149, payment-t261

## A wrong key found at the start (2026-11-21)

**Situation.** A deploy carries Stripe's publishable key instead of the secret one, a sandbox key
pointed at the live address, or no merchant salt for PayTR. Nothing fails until the first
customer pays.

**In NestJS.** The SDK client is built without a check; the first payment finds the problem.

**What Leyyo offers.** The config of every connection is read and checked at start: a missing
key or a value of the wrong type stops it. Every driver checks its keys and options when the
connection opens: a key of the wrong kind or a setting that cannot work stops the open; where a
key says its environment, the driver sends it to the right address. A connection opens on its
first operation; with `PAYMENT_EAGER=true` every payment connection opens at start, so these
checks stop the start too.

**What it brings.**

- With `PAYMENT_EAGER=true` a broken setup fails the deploy, not a customer's payment.

**payment-u42** payment-t127, payment-t65

**payment-e288** payment-t240, payment-t54

**payment-d289** payment-t253, payment-t218, payment-t228, payment-t181, payment-t64

## Turkish payment providers (2026-11-21)

**Situation.** A Turkish rental takes cards through iyzico, Craftgate or PayTR: hosted forms with
the buyer and the basket, installments, prices as decimal TL, and callbacks signed with a hash of
fields in a fixed order.

**In NestJS.** iyzipay-node, or the hash of PayTR written by hand from its PHP example.

**What Leyyo offers.** One driver each, with the same calls as Stripe or Adyen: `checkout` opens
the hosted form, `verify` checks the callback, `get` and `refund` work by the payment id. Amounts
stay integers of minor units; the drivers write the decimals.

**What it brings.**

- A rental can move between the Turkish providers, or add one abroad, in the setup.
- The order of hashed fields lives in a tested driver, not in the application.

**payment-u43** payment-t144, payment-t150, payment-t208, payment-t211, payment-t132, payment-t137

**payment-e290** payment-t145, payment-t210

**payment-d291** payment-t209

## Payment connections that open when first used (2026-11-27)

**Situation.** A rental application sets up Stripe, Craftgate and PayPal, but a test pod, a worker
and a region use only one of them. Every provider's client is still made at start, and the pod's
readiness waits for providers it never calls.

**In NestJS.** A provider written by hand builds its client in `onModuleInit` or in a factory;
deferring it is the application's own code, with its own guard against two first calls at once.

**What Leyyo offers.** A payment connection reads and checks its config at start and opens on its
first operation, `verify` of a webhook included; concurrent first operations share one open. Its
health check is `UP` with `{ connection: 'idle' }` until then. `.configure({ eager: true })` or
`PAYMENT_<DRIVER>_EAGER=true` opens one at start; `PAYMENT_EAGER` decides for all of them.

```ts
PaymentStripe.configure(PAYMENT_STRIPE_CONFIG); // opens on its first checkout
PaymentCraftgate.configure(PAYMENT_CRAFTGATE_CONFIG); // PAYMENT_CRAFTGATE_EAGER=true: opens at start
// PAYMENT_EAGER=true: every payment connection opens at start, whatever the code says
```

**What it brings.**

- A provider that a process never calls makes no client and delays no start.
- A wrong config still stops the start; only the open waits.
- One key opens every provider at start for a deploy that wants them all checked there.
- The memory connection of the tests (`PaymentMemory`) opens at start, as it loads nothing: a test
  reads its `native` right after the start. `eager: false` or `PAYMENT_EAGER=false` leaves it for
  its first operation, to test the lazy path.
- `connectionScope` (`process`, `request`) is in the options already, so a driver that opens a
  client per request on an edge runtime comes later without changing the API; the open on the
  first operation stays as it is.

**payment-u311** test-t150, test-t158, test-t151, payment-t308, payment-t309, payment-t310, payment-t312

**payment-d315** payment-t313 — `connectionScope: 'request'` on a driver that runs `process` only:
refused at attach, or at start when the options come from a config, never ignored.

**payment-e316** payment-t314 — A driver that lists `request` in its `connectionScopes` runs per
request: a connection of that scope never opens at start (its driver's default eagerness is
ignored), and `eager: true` or `PAYMENT_EAGER=true` with it is refused.
