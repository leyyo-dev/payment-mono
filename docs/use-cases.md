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

**payment-e283** payment-t350, payment-t212, payment-t259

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

## Webhooks of Braintree and Amazon Pay verified by the connection (2026-12-18)

**Situation.** A rental takes PayPal and cards through Braintree in the US and Amazon Pay in
Germany. Braintree posts its webhooks as a form with a base64 XML payload signed by the API key
pair; Amazon Pay sends its notifications through Amazon SNS, signed by AWS with a certificate the
message points to. Until now the application could only poll `get`.

**In NestJS.** The Braintree SDK and its XML parser for one, an SNS message validator package and
an Amazon Pay SDK for the other, each wired into a controller by hand; nothing stops an SNS
message of somebody else's topic, and the event is trusted as it came.

**What Leyyo offers.** `verify` of both drivers, the same call as Stripe's: Braintree's signature
is checked offline with the connection's key pair and its XML read without a parser; Amazon Pay's
SNS message is checked against a certificate of an SNS host only (cached), its topic against
`snsTopicArns`, a subscription confirmed by itself, and the event built from the charge or the
refund read from Amazon Pay's API, never from the message.

```ts
PaymentAmazonpay.configure(PAYMENT_AMAZONPAY_CONFIG); // PAYMENT_AMAZONPAY_SNS_TOPIC_ARNS=arn:aws:sns:...

@PaymentWebhook('main')
async onAmazonPay(events: readonly PaymentEvent[]): Promise<void> {
  for (const event of events) await this.rentals.settle(event.paymentId, event.status);
}
```

**What it brings.**

- One webhook route per provider, whatever the provider's format (JSON, a form of XML, SNS).
- A forged or foreign message never reaches the application: a certificate off SNS, another
  topic or a changed field is `PaymentSignatureError`.
- The amount and the status of an Amazon Pay event are Amazon Pay's own, read after the check.

**payment-u375** payment-t352, payment-t353, payment-t356, payment-t357, payment-t358

## The provider's own digits, baskets and partial captures (2026-12-18)

**Situation.** The rental also sells in Chile and Kuwait through Checkout.com, refunds a basket of
a bike and a helmet in part through iyzico, and captures less than it authorized on Square when a
rider returns a bike early.

**In NestJS.** Each SDK takes the provider's own minor units, so CLP must be multiplied by 100 for
Checkout.com by the application; iyzico refunds per item, so the application spreads the amount
itself; Square needs an `UpdatePayment` before `complete`, also written by hand.

**What Leyyo offers.** Amounts stay in ISO 4217 minor units; the Checkout.com driver rescales to
its digits (CLP times 100, three-decimal amounts ending in 0, nine digits at most) and back. The
iyzico driver plans a refund of a basket over its items before any call and refunds each item;
a failure after an item went through says which ones did. Square's `capture` with an amount
lowers the payment first, then completes it.

```ts
await checkoutcom.create({ amount: { value: 15000, currency: 'CLP' }, reference, paymentMethod });
await iyzico.refund({ paymentId, amount: { value: 700, currency: 'TRY' } }); // item by item
await square.capture({ paymentId, amount: { value: 800, currency: 'EUR' } }); // UpdatePayment, complete
```

**What it brings.**

- The same amount means the same money with every provider.
- A partial refund of a basket is one call, and its failure halfway is never silent.

**payment-u376** payment-t354, payment-t350, payment-t351, payment-t348

## What the provider keeps of an order (2026-12-18)

**Situation.** Klarna through Mollie needs the order lines; Paddle sells a day pass from its
catalog to a known Paddle customer; the rental keeps a rental id on Square's payment link; a
refund's reason should show up in Checkout.com's dashboard.

**In NestJS.** Every SDK has its own shape for lines, customers and metadata, mapped by hand per
provider.

**What Leyyo offers.** The order's `items`, `customer` and `metadata` go where each provider keeps
them: Mollie's `lines`, Paddle's `price_id` (`pri_`) and `customer_id` (`ctm_`) with a pinned
`Paddle-Version`, the metadata of a Square link's order (refused beyond Square's 10 entries), a
Checkout.com refund's reason in its metadata.

**What it brings.**

- Pay-later methods that need lines work through Mollie without extra code.
- What cannot be kept is refused before the call, never dropped in silence.

**payment-u377** payment-t345, payment-t346, payment-t347, payment-t349, payment-t355

## Canceling and reversing where the provider answers later (2026-12-19)

**Situation.** A rider cancels a rental paid through Adyen before the bike is handed over; the
operator does not know whether the nightly capture ran already.

**In NestJS.** Adyen's SDK answers `received` to a cancel or a reversal, without the payment; the
application writes its own "pending" record and waits for the webhook.

**What Leyyo offers.** `cancel` voids an authorization and `refund` without an amount reverses
the whole payment, whichever state it is in; both answer `pending` without an amount, since Adyen
tells none, and the notification names the end (`canceled`, or the refund).

```ts
await adyen.cancel({ paymentId }); // POST /payments/{id}/cancels
await adyen.refund({ paymentId }); // POST /payments/{id}/reversals: refunds or cancels
```

**What it brings.**

- `cancel` never gives back money that was taken; a reversal does what the payment's state needs.
- No made-up amount in an answer the provider gave without one.

**payment-u448** payment-t384, payment-t385

## A chargeback arrives (2026-12-19)

**Situation.** A customer tells the bank that a rental was never made. The provider takes the
money back and gives the merchant some days to answer.

**In NestJS.** Every provider has its own event names, statuses and evidence API; the application
maps `needs_response`, `EVIDENCE_REQUIRED`, `evidence_required` and `OPEN` by hand, and a dispute
event read as a payment event marks a paid order as something else.

**What Leyyo offers.** A verified notification of a dispute has `disputeId` and `disputeStatus`
and leaves the payment's `status` alone. `getDispute` answers the amount, the reason code and
`respondBy`; `answerDispute` accepts it or contests it with a text. What a provider cannot take
(a text above its limit, a contest that needs documents) is refused before the call.

```ts
const dispute = await payment.getDispute(event.disputeId);
await payment.answerDispute({ disputeId: dispute.id, action: 'contest', evidence });
```

**What it brings.**

- One status list for Stripe, Checkout.com, Square, Braintree, PayPal, Razorpay, Adyen and Paddle.
- An order is never marked unpaid because a dispute was opened.
- The deadline is in the answer, so a job can warn before it passes.

**payment-u449** payment-t378, payment-t379, payment-t380, payment-t388, payment-t390,
payment-t391, payment-t392, payment-t386, payment-t404, payment-t405, payment-t406, payment-t407,
payment-t410, payment-t411, payment-t412, payment-t416, payment-t417, payment-t418, payment-t419,
payment-t424, payment-t425, payment-t426, payment-t427, payment-t432, payment-t433, payment-t434,
payment-t444

## Paying again with a saved card (2026-12-19)

**Situation.** A regular rider wants to pay the next rental with one tap, without typing the card
again; on request the account and its cards must be erased.

**In NestJS.** The application calls each SDK's customer and vault API, and it is easy to log or
store more of a card than it may.

**What Leyyo offers.** `saveCustomer` keeps the customer at the provider, `saveMethod` saves the
method of a token made in the browser, `create` pays with the saved method's id, `listMethods`
shows the brand and the last four digits only, `deleteCustomer` erases the customer and its
methods. No card number ever reaches the platform.

```ts
const customer = await payment.saveCustomer({ customer: { id: rider.id, email: rider.email } });
const card = await payment.saveMethod({ customerId: customer.id, paymentMethod: token });
await payment.create({ amount, reference, customerId: customer.id, paymentMethod: card.id });
```

**What it brings.**

- One flow for Stripe, Square and Braintree; PayPal's vault and Mollie's mandates fit the same calls.
- The application stays in PCI DSS SAQ A while offering one-tap payments.
- Erasing a customer is one call, also where the provider keeps the cards otherwise.

**payment-u450** payment-t381, payment-t382, payment-t383, payment-t387, payment-t389,
payment-t393, payment-t394, payment-t395, payment-t420, payment-t421, payment-t422, payment-t423,
payment-t428, payment-t429, payment-t430, payment-t431, payment-t435, payment-t436, payment-t437,
payment-t438, payment-t440, payment-t441, payment-t442

## Charging in several currencies on one Braintree connection (2026-12-23)

**Situation.** A rental company charges in euros, dollars and pounds. Braintree has one merchant
account per currency and charges in the account's currency whatever the request says.

**In NestJS.** The application keeps a map of currency to merchant account next to the SDK and
passes the id with every sale; a currency missing from the map is charged on the default account,
the same digits in another currency.

**What Leyyo offers.** `merchantAccounts` of the Braintree connection: one merchant account per
currency beside the default pair. Each is checked against Braintree when the connection opens; a
charge goes to the account of its currency, and a currency without an account is refused before
any call.

```ts
PaymentBraintree.configure({
  publicKey,
  privateKey,
  currency: 'EUR', // the default account
  merchantAccounts: { USD: 'velo_usd', GBP: 'velo_gbp' }, // PAYMENT_BRAINTREE_MERCHANT_ACCOUNTS=USD:velo_usd,GBP:velo_gbp
}).attach();

await payment.create({ amount: { value: 1050, currency: 'USD' }, reference, paymentMethod });
```

**What it brings.**

- One connection, one health check and one set of keys for all currencies of the business.
- A wrong account id or currency stops the start, not a customer's charge.
- A charge in a currency nobody set up is a `PaymentInvalidError`, never money in the wrong currency.

**payment-u471** payment-t451, payment-t452, payment-t453

## Paying a vendor out (2026-12-23)

**Situation.** At the end of the week the platform pays each bike owner their share of the
rentals: to a PayPal address in Europe, to a bank account in India. A payout must never go out
twice, and the platform must learn when one did not arrive.

**In NestJS.** The application calls PayPal's batch API and RazorpayX's payout API by hand, each
with its own idempotency header, statuses and webhook check; a timeout is retried with a new key
and the vendor is paid twice.

**What Leyyo offers.** `@leyyo/payment-payout`: `create` sends one payout to a recipient, `get`
reads it, `verify` maps the provider's signed webhook, with one status list for every driver
(`@leyyo/payment-payout-paypal`, `@leyyo/payment-payout-razorpay`). An error of `create` carries
the idempotency key, so the same payout is asked again, never a second one.

```ts
const payout = payouts.get();
const made = await payout.create({
  amount: { value: 1050, currency: 'EUR' },
  recipient: { kind: 'email', value: owner.paypalEmail },
  reference: settlement.id,
  idempotencyKey: settlement.id,
});

const [event] = await payout.verify({ headers, body: rawBody });
if (event?.status === 'returned' || event?.status === 'failed') {
  await settlements.reopen(event.reference, event.failure);
}
```

**What it brings.**

- One call and one status list for PayPal Payouts and RazorpayX; the recipient says how it is paid.
- A payout whose outcome is unknown is an error class of its own, with the key to ask again.
- Money that came back (`returned`) is told apart from a payout that never left (`failed`).

**payment-u472** payment-t454, payment-t455, payment-t456, payment-t457, payment-t458,
payment-t459, payment-t460, payment-t461, payment-t462, payment-t463, payment-t464, payment-t465,
payment-t466, payment-t467, payment-t468, payment-t469, payment-t470

## Saved cards where the provider keeps them its own way (2026-12-23)

**Situation.** The rental shop moves its Brazilian riders to Mercado Pago and its European ones to
Adyen or Checkout.com, and wants the saved cards to keep working through the same calls.

**In NestJS.** Checkout.com has customers and instruments, Adyen only a shopper reference of the
merchant's own, Mercado Pago customers whose cards need the security code again; each needs its
own service, and each tempts the application to keep more of a card than it may.

**What Leyyo offers.** The same `saveMethod`, `listMethods` and `deleteMethod`. Checkout.com adds
`saveCustomer` and `deleteCustomer`; Adyen takes the application's own id of the customer as
`customerId`; Mercado Pago lists the cards and pays with a new token of its card form. What a
provider cannot do is refused before the call, and its README says how to pay again.

```ts
// Adyen: the rider's own id is the owner; the stored method's id pays.
const card = await adyen.saveMethod({ customerId: rider.id, paymentMethod: dropInData });
await adyen.create({
  amount,
  reference,
  returnUrl,
  customer: { id: rider.id },
  paymentMethod: card.id,
});

// Mercado Pago: the card form makes a token from the saved card and the code typed again.
await mercadopago.create({ amount, reference, customerId, paymentMethod: `master:${newToken}` });
```

**What it brings.**

- One list of saved cards (brand, last four digits, expiry) for six providers.
- No customer record invented where the provider keeps none.
- A Brazilian CPF or an Argentine DNI goes to Mercado Pago with one option, not guessed.

**payment-u487** payment-t473, payment-t474, payment-t475, payment-t476, payment-t477,
payment-t478, payment-t479

## A dispute at Amazon Pay, a chargeback at Mercado Pago (2026-12-23)

**Situation.** A buyer disputes an Amazon Pay charge, and a bank takes back a Mercado Pago
payment; support wants both in the same queue as the Stripe disputes.

**In NestJS.** Amazon Pay's states, reason codes and resolutions are mapped by hand; Mercado
Pago's chargeback id is a number too long for `JSON.parse`, so the id in the queue is wrong by a
few digits and the chargeback is never found again.

**What Leyyo offers.** `getDispute` and `answerDispute` for Amazon Pay with the status list of
every driver. Mercado Pago's chargeback notification is an event with the exact `disputeId` and
its `paymentId`; it has no status, because Mercado Pago tells none.

```ts
const dispute = await amazonpay.getDispute(disputeId);
if (dispute.status === 'needs-response') {
  await amazonpay.answerDispute({ disputeId, action: 'contest', evidence });
}
```

**What it brings.**

- Amazon Pay disputes are answered from the same code as the others.
- A chargeback's id is never rounded.
- Nothing is told that the provider did not tell: no guessed outcome.

**payment-u488** payment-t480, payment-t481, payment-t482

## A payment shared among the shops of a marketplace (2026-12-24)

**Situation.** The bike rental lets other shops rent out their bikes on its site. The rider pays once;
the shop gets its part, the platform keeps a fee, and the shop's money waits until the bike was handed
over. In Turkey this runs on iyzico, abroad on Adyen.

**In NestJS.** Each provider's marketplace is another request built by hand: sub-merchant prices per
basket item at iyzico, split instructions at Adyen. A sum that is a cent off is found by the provider,
or books the difference to the wrong account, and a refund comes out of whichever pocket the provider
picks.

**What Leyyo offers.** `splits` on the same `checkout`, `capture` and `refund`, and `releaseSplit`
where the provider holds the money:

```ts
const lira = (value: number) => ({ value, currency: 'TRY' });
const { url } = await payment.checkout({
  amount: lira(30_000),
  reference: rental.number,
  returnUrl,
  customer,
  splits: [{ seller: shop.providerId, amount: lira(27_000), fee: lira(3000) }],
});

// The bike was handed over: the shop's money may go.
if (payment.supports('release-split')) {
  await payment.releaseSplit({ paymentId, seller: shop.providerId });
}
```

**What it brings.**

- One shape for five providers; the shares and the fees are checked to the cent before any call.
- What a provider cannot do is refused with the field, never sent in part.
- A refund can say who gives the money back, where the provider lets the platform choose.
- A complaint before the payout: `holdSplit` takes the release back (Stripe, iyzico, Craftgate).

**payment-u506** payment-t494, payment-t495, payment-t496, payment-t497, payment-t498,
payment-t499, payment-t500, payment-t501, payment-t502, payment-t503, payment-t504, payment-t505, payment-t538, payment-t539, payment-t540

## Selling a subscription (2026-12-24)

**Situation.** Velo sells its software to rental shops: a monthly plan per shop, a trial of two
weeks, more seats when a shop hires. Shops abroad pay through Stripe; in some countries Paddle sells
in its own name and takes care of the sales tax. A shop must never be billed twice because a call
timed out.

**In NestJS.** The application uses each provider's SDK by hand. A change of seats is a difference of
items at Stripe and the whole list at Paddle, a cancel at the end of the period is a flag at one and
an action at the other, and what a provider cannot do shows up in production.

**What Leyyo offers.** `@leyyo/billing` with one contract for `@leyyo/billing-stripe`,
`@leyyo/billing-paddle` and `@leyyo/billing-mollie`; the prices stay the provider's:

```ts
const billing = billings.get();
const { url } = await billing.checkout({
  items: [{ priceId: 'price_...', quantity: shop.seats }],
  reference: shop.id,
  ...(billing.supports('trial') ? { trialDays: 14 } : {}),
  returnUrl: 'https://velo.example/welcome', // not with Paddle, whose checkout runs on your own page
});

// The shop hired somebody: what it has after the change, billed with the next invoice.
await billing.change({ subscriptionId, items: [{ priceId: 'price_...', quantity: shop.seats }] });
await billing.cancel({ subscriptionId, at: 'period-end' });
```

**What it brings.**

- A change says what the shop has afterwards; the same call twice gives the same subscription.
- What a provider lacks is refused by name before any call, and `supports` tells it beforehand.
- An unknown outcome is an error of its own, with the key to ask again where the provider takes one.

**payment-u533** payment-t507, payment-t508, payment-t509, payment-t515, payment-t516, payment-t518,
payment-t519, payment-t521, payment-t522, payment-t524, payment-t525, payment-t527, payment-t528

## Access that follows the subscription (2026-12-24)

**Situation.** A shop that pays may open the software, one that stopped paying may not. The provider
renews at night, tries a failed card again for days and cancels in the end; the application hears of
it only through webhooks, twice at times and out of order.

**In NestJS.** A controller per provider checks a signature by hand and switches over its event names;
which statuses still give access is decided again for each of them.

**What Leyyo offers.** `verify` checks the notification and names what happened with one literal, `get`
reads the one status:

```ts
for (const event of await billing.verify({ headers, body: rawBody })) {
  if (event.kind !== undefined && event.subscriptionId !== undefined) {
    const now = await billing.get(event.subscriptionId);
    await shops.setAccess(now.reference, now.status === 'active' || now.status === 'trialing');
    if (event.kind === 'payment-failed' && now.paymentUrl !== undefined) {
      await mails.askToPay(now.reference, now.paymentUrl);
    }
  }
}
```

**What it brings.**

- Six kinds of events and eight statuses for three providers, with the provider's own word beside.
- Reading the subscription makes the order and the number of the notifications unimportant.
- Mollie's unsigned webhook is as safe as a signed one: the payment is read back with the key.
- Leyyo keeps no copy that could disagree with the provider.

**payment-u534** payment-t510, payment-t511, payment-t517, payment-t520, payment-t523, payment-t526,
payment-t529
