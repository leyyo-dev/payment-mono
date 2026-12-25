# Design

Payment providers of the Leyyo platform: the APIs of payment gateways, in the same shape as the
other leyyo data-source repos (`dsr`) and as leyyo/email-mono and leyyo/sms-mono: a named
connection set up with `.configure(...)`, opened on its first operation (at start when it is
eager) and closed by the lifecycle, in a pool and in DI,
with a health check, metrics and mapped errors. Decided 2026-11-21.

## Packages

| Folder                       | Package                          | Class                | Library                                        | State |
| ---------------------------- | -------------------------------- | -------------------- | ---------------------------------------------- | ----- |
| `workspaces/base`            | `@leyyo/payment`                 | `PaymentBase`        | none                                           | built |
| `workspaces/stripe`          | `@leyyo/payment-stripe`          | `PaymentStripe`      | `HttpClient` (no SDK)                          | built |
| `workspaces/adyen`           | `@leyyo/payment-adyen`           | `PaymentAdyen`       | `HttpClient` (no SDK)                          | built |
| `workspaces/paypal`          | `@leyyo/payment-paypal`          | `PaymentPaypal`      | `HttpClient`, `oidcClientCredentials` (no SDK) | built |
| `workspaces/checkoutcom`     | `@leyyo/payment-checkoutcom`     | `PaymentCheckoutcom` | `HttpClient` (no SDK)                          | built |
| `workspaces/mollie`          | `@leyyo/payment-mollie`          | `PaymentMollie`      | `HttpClient` (no SDK)                          | built |
| `workspaces/square`          | `@leyyo/payment-square`          | `PaymentSquare`      | `HttpClient` (no SDK)                          | built |
| `workspaces/braintree`       | `@leyyo/payment-braintree`       | `PaymentBraintree`   | `HttpClient` over its GraphQL API (no SDK)     | built |
| `workspaces/razorpay`        | `@leyyo/payment-razorpay`        | `PaymentRazorpay`    | `HttpClient` (no SDK)                          | built |
| `workspaces/mercadopago`     | `@leyyo/payment-mercadopago`     | `PaymentMercadopago` | `HttpClient` (no SDK)                          | built |
| `workspaces/paytr`           | `@leyyo/payment-paytr`           | `PaymentPaytr`       | `HttpClient`                                   | built |
| `workspaces/craftgate`       | `@leyyo/payment-craftgate`       | `PaymentCraftgate`   | `HttpClient` (no SDK)                          | built |
| `workspaces/paddle`          | `@leyyo/payment-paddle`          | `PaymentPaddle`      | `HttpClient` (no SDK)                          | built |
| `workspaces/iyzico`          | `@leyyo/payment-iyzico`          | `PaymentIyzico`      | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/amazonpay`       | `@leyyo/payment-amazonpay`       | `PaymentAmazonpay`   | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/wechatpay`       | `@leyyo/payment-wechatpay`       | `PaymentWechatpay`   | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/http`            | `@leyyo/payment-http`            | `@PaymentWebhook`    | `@leyyo/server` (`HttpRequest.rawBody`)        | built |
| `workspaces/payout`          | `@leyyo/payment-payout`          | `PayoutBase`         | none                                           | built |
| `workspaces/payout-paypal`   | `@leyyo/payment-payout-paypal`   | `PayoutPaypal`       | `HttpClient`, `oidcClientCredentials` (no SDK) | built |
| `workspaces/payout-razorpay` | `@leyyo/payment-payout-razorpay` | `PayoutRazorpay`     | `HttpClient` (no SDK)                          | built |
| `workspaces/billing`         | `@leyyo/billing`                 | `BillingBase`        | none                                           | built |
| `workspaces/billing-stripe`  | `@leyyo/billing-stripe`          | `BillingStripe`      | `HttpClient` (no SDK)                          | built |
| `workspaces/billing-paddle`  | `@leyyo/billing-paddle`          | `BillingPaddle`      | `HttpClient` (no SDK)                          | built |
| `workspaces/billing-mollie`  | `@leyyo/billing-mollie`          | `BillingMollie`      | `HttpClient` (no SDK)                          | built |

Alipay+ and the Turkish banks' virtual POS have no package; why is in the decisions below and in
`docs/todo.md` of leyyo/common-mono.

## The base

- `PaymentBase<N, O, C>` has seven operations besides `connect`, `close` and `ping`: `create`,
  `checkout`, `get`, `capture`, `cancel`, `refund` and `verify`. Every operation checks its request
  and builds a wire form (`WireCreate`, `WireCheckout`, ...) before the driver sees it; an invalid
  request (`PaymentInvalidError`, 400, with the `field`) never reaches a provider, never costs
  money and never changes the state of the connection. Since 2026-12-19 it also has `getDispute`
  and `answerDispute` (decision 21) and `saveCustomer`, `deleteCustomer`, `saveMethod`,
  `listMethods` and `deleteMethod` (decision 22), with the features `get-dispute`,
  `answer-dispute`, `saved-customers` and `saved-methods` and a protected method each
  (`readDispute`, `answerPaymentDispute`, `saveProviderCustomer`, `deleteProviderCustomer`,
  `savePaymentMethod`, `listPaymentMethods`, `deletePaymentMethod`).
- A driver lists its `features` (`PaymentFeature`: the seven operations, `partial-capture` and
  `partial-refund`) and implements the protected method of each (`createPayment`,
  `createCheckout`, `readPayment`, `capturePayment`, `cancelPayment`, `refundPayment`,
  `verifyNotification`), plus `open`, `disconnect`, `errorClassOf` and optionally `pingServer`. An
  operation outside `features` fails with `PaymentUnsupportedError` (501) before any call; a
  feature listed without its method is `leyyo.payment.missing-operation`.
- The options every driver shares: `connectTimeoutMs`, `callTimeoutMs` (1 minute, `0` off),
  `webhookToleranceMs` (5 minutes) and `eager` (off). Each driver has its own config class
  (`PAYMENT_{DRIVER}_*`); the base has `PaymentConfig` (`PAYMENT_CONFIG`) for the area's one key,
  `PAYMENT_EAGER`, which wins over a connection's `eager`.
- Errors, one class each: `PaymentUnavailableError` (503, the only one that marks an optional
  connection down), `PaymentAuthenticationError` (500), `PaymentQuotaError` (429),
  `PaymentTimeoutError` (504), `PaymentOutcomeUnknownError` (502), `PaymentInvalidError` (400),
  `PaymentDeclinedError` (402), `PaymentRejectedError` (422), `PaymentCurrencyMismatchError`
  (422), `PaymentConflictError` (409), `PaymentNotFoundError` (404), `PaymentSignatureError` (401),
  `PaymentUnsupportedError` (501) and `PaymentProviderError` (502). `classOfStatus(status)` maps
  HTTP statuses after the provider's codes, `classOfNetwork(e)` a failed connection (decision 18).
  A wrong request, a missing feature, a currency that is not the payment's and a forged
  notification are never reported to the connection's state.
- Metrics: `payment_operations_total{connection, op, outcome}` and
  `payment_operation_duration_seconds{connection, op, outcome}`.
- `paymentCurrencyTool` (ISO 4217 exponents, decimal text, rescaling) and the HMAC helpers `webhookHmac` of `@leyyo/webhook-signature`
  (HMAC, constant-time comparison, timestamp tolerance) are what the drivers share.
- `PaymentMemory` (`prv.6.8`, `prv.6.11`) has every feature and the life of a real payment, and
  opens at start unless `eager: false`;
  `paymentSuite` of `@leyyo/payment-testing` (a test-only package: a dev dependency, with Vitest) is the behaviour every driver must pass.

## Decisions

1. **Payments are a data-source area** (2026-11-21, `prv.6.1`): named connections (`main`, `eu`,
   `tr`), several providers side by side (iyzico or PayTR for Turkish cards, Stripe for the rest),
   not one provider of the application. The pool is `payments`.
2. **Scope of phase 1: one-off payments** (2026-11-21): `create` (amount, currency, reference,
   description, customer, items, return and cancel addresses, metadata, capture now or later),
   `get`, `capture` (full or partial), `cancel` (void), `refund` (full or partial, several),
   `checkout` (a hosted page) and `verify`. Each driver maps what its API has and refuses the rest
   before the call; `features` tells which operations it has. Not every provider has every
   operation: Adyen's Checkout API cannot read a payment (no `get`), PayPal, Razorpay, Paddle and
   PayTR take payments only on their own pages (no `create`), Razorpay, Paddle and PayTR have no
   void or no deferred capture.
3. **The hosted checkout is the default way to take a card** (2026-11-21): the provider's page
   takes the card, 3-D Secure / SCA, wallets (Apple Pay, Google Pay) and local methods; the
   application sends the customer to `url` and learns the result from the notification or with
   `get`. `create` is for a token that the provider's component made in the browser.
4. **Never a card number** (2026-11-21): the platform never takes a PAN or a CVC, only provider
   tokens, payment-method ids or hosted pages, so it stays in the scope of PCI DSS SAQ A. Drivers
   refuse what looks like raw card data (`payment-method`): Adyen's `paymentMethod` is the
   `state.data.paymentMethod` of its Drop-in / Components (encrypted secured fields) and any
   `number`, `cvc` or expiry in clear is refused; Checkout.com takes only `tok_` / `src_`, Square
   only `cnon:` / `ccof:`, Craftgate only a stored card (`cardUserKey:cardToken`), Mercado Pago
   only a card token of its card form. Providers that need raw card data on the server (the
   Turkish banks' virtual POS: Garanti BBVA, İş Bankası, Yapı Kredi Posnet; PayTR's Direct API)
   are not built (`docs/todo.md` of leyyo/common-mono, `np`).
5. **Money in minor units** (2026-11-21): an amount is `{ value, currency }`, `value` a safe
   integer of the minor unit, `currency` an active ISO 4217 code; an unknown code is refused. The
   base knows every exponent (JPY 0, KWD 3, CLF 4) and gives drivers the decimal text
   (`10.50`); nothing is computed in floating point. Where a provider's digits differ from ISO
   4217 the driver rescales and refuses what does not fit (Stripe: ISK and UGX with two digits,
   MGA with none, three-decimal amounts ending in 0; Adyen: CLP and ISK with two, CVE and IDR with
   none; PayPal: HUF, JPY and TWD with none; Checkout.com: CLP with two). A provider that wants a JSON number (Mercado Pago,
   Craftgate) gets `Number(decimal text)`, parsed from exact text, never computed.
6. **Idempotency on every call that changes something** (2026-11-21): `create`, `checkout`,
   `capture`, `cancel` and `refund` carry an idempotency key, the given one or a new UUID, sent the
   way the provider takes it (`Idempotency-Key` of Stripe, Adyen and Mollie, `PayPal-Request-Id`,
   `Cko-Idempotency-Key`, `X-Idempotency-Key` of Mercado Pago, `x-idempotency-key` of Craftgate,
   `idempotency_key` in Square's bodies, `apiRequestKey` in Braintree's mutations,
   `X-Refund-Idempotency` for Razorpay's refunds). The key travels with the error of a failed call
   (`params.idempotencyKey`), so a call that timed out is repeated with the same key. Paddle and
   PayTR have no key, and Razorpay none but for refunds: their READMEs say so, and a unique order
   reference (`merchant_oid`, `reference_id`) stands in where the provider has one. Nothing is
   faked. Changed 2026-11-26 (common-1365): only the operations a driver lists in
   `idempotentOperations` (all five by default; none for Paddle, PayTR and iyzico; refunds for
   Razorpay and WeChat Pay, whose `out_refund_no` is the key without a reference) carry the key
   with their error, so no error tells to repeat a call with a key the provider ignores.
   Providers forget keys (Mollie after an hour), so a repeat with the caller's own key looks for the
   first one by a hash of the key kept with it (`sendOnce`, `markOf`), and where nothing can be
   kept, a repeat told by `firstTriedAt` after `keyLifetimesMs` is refused as an unknown outcome
   (2026-12-24, payment-t608 to payment-t621). What is found is answered only when it is what the
   call asks for (amount, recipient, items), and nothing is sent when not everything could be read;
   both are decided once, in `paymentKeyTool` (payment-t624 to payment-t638). Times a provider does not publish are taken as a day.

7. **Notifications are verified by the connection** (2026-11-21, changed from "a pure function
   over the headers and the raw body"): `verify({ headers, body })` is an operation of the
   connection, since its secrets live in the connection's config and three providers cannot be
   verified offline: PayPal (its verification API; its offline check needs a certificate
   downloaded from a URL the notification names), Mollie (classic webhooks carry only the id; the
   payment is read from the API) and Mercado Pago (it signs only the id; the payment is read after
   the signature is checked); Amazon Pay joined them on 2026-12-18 (its SNS certificate is
   downloaded, the object of the notification read). It has no dependency on a server: the application hands it the raw
   body and the headers. Signatures are HMACs compared in constant time (`webhookHmac` of `@leyyo/webhook-signature`),
   the timestamp within `webhookToleranceMs` where the provider signs one (Stripe, Paddle); a
   driver that cannot verify a notification refuses it with `PaymentSignatureError`. A
   notification's amount or status is never trusted before that.
8. **Statuses** (2026-11-21): one literal, `PaymentStatus`: `requires-action`, `pending`,
   `authorized`, `succeeded`, `canceled`, `expired`, `failed`, `refunded`, `partially-refunded`.
   `succeeded`, not `captured`: most payments are taken at once and never see a capture;
   `expired` apart from `canceled`, since Stripe sessions, Mollie, PayPal authorizations,
   Braintree authorizations and Checkout.com payments expire on their own and an application tells
   an abandoned page from a void. Refunds have `PaymentRefundStatus` (`pending`, `succeeded`,
   `failed`, `canceled`). Every driver maps its statuses in a table of its README and keeps the
   original in `providerStatus`.
9. **A decline is an error of its own** (2026-11-21): `PaymentDeclinedError` (402) for the issuer's
   or the provider's decline, apart from `PaymentRejectedError` (422) for a request the provider
   refuses for the payment's state. Providers that answer a declined payment as a payment
   (Adyen's `Refused`, Mollie's and Mercado Pago's `failed`, Razorpay) answer it as `failed`
   with the provider's code in `failure`, not as an error.
10. **No retries** (2026-11-21): a payment that timed out may have been made; no driver retries,
    `retry: false` on every call. The idempotency key (decision 6) makes the caller's retry safe.
11. **`HttpClient` for every driver; the `Authorization` finding** (2026-11-21, decision 15 of
    leyyo/email-mono): `HttpClient` of `@leyyo/http` writes `Authorization` only as `Bearer`
    (`tokenProvider`) or `Basic` (`basicAuth`). Every built driver fits: Bearer for Stripe,
    Checkout.com, Mollie, Square, Mercado Pago and Paddle; Basic for Razorpay and Braintree;
    PayPal's OAuth client credentials through `oidcClientCredentials` (Basic of the client id and
    secret at the token endpoint, a Bearer token after); Adyen's `X-API-Key` and Craftgate's
    `x-api-key`, `x-rnd-key` and `x-signature` are headers of their own; PayTR hashes in the form
    body. No vendor SDK is used. What does not fit: iyzico (`Authorization: IYZWSv2 ...`, an HMAC of
    each request), Amazon Pay (`AMZN-PAY-RSASSA-PSS-V2`), WeChat Pay API v3
    (`WECHATPAY2-SHA256-RSA2048`) and Checkout.com's legacy secret keys (sent without `Bearer`). A
    request signer of `HttpClient` (a hook that gets the method, the URL, the headers and the body
    and returns headers, `Authorization` included) would bring them in. Changed 2026-11-22:
    `HttpClientConfig.signer` came with `@leyyo/http` 2.0.22, and each of them signs inside its
    driver (`paymentIyzicoSigner`, `paymentAmazonpaySigner`, `paymentWechatpaySigner`; Checkout.com
    writes the previous platform's key as it is). The signer runs on every try, so a timestamp or
    a nonce is fresh each time. The signatures are checked against the providers' own SDKs and
    their test vectors where they have one (iyzipay-node, wechatpay-go; Amazon Pay's RSASSA-PSS is
    randomized and has none).
12. **iyzico without its SDK** (2026-11-21, built 2026-11-22): its SDK `iyzipay` 2.0.71 runs on
    `postman-request` (a fork of the deprecated `request`) with callbacks, its own HTTP stack and
    no `AbortSignal` or per-call timeout, so it would bypass the http-client provider, its metrics
    and limits. The driver signs `IYZWSv2` itself (decision 11) and checks the `signature` of
    every answer that has one, with the fields iyzico's SDK checks.
13. **Apple Pay and Google Pay are methods, not drivers** (2026-11-21): the gateways show them on
    their hosted pages once enabled; on the server their token is the gateway's payment-method
    token (Stripe `pm_...`, a Braintree nonce, a Square source id), which `create` takes. The
    platform never decrypts a wallet token. Apple Pay on the web needs the domain verified with
    the gateway (the file `/.well-known/apple-developer-merchantid-domain-association`), Google Pay
    the gateway's `gateway` / `gatewayMerchantId` in its tokenization spec when the application
    uses Google Pay's own script; the root README has the steps. Alipay and WeChat Pay are methods
    of Stripe and Adyen the same way.
14. **Paddle is the merchant of record** (2026-11-21): one-off transactions only, with non-catalog
    prices (an item may name a catalog price by its `pri_` id since 2026-12-18, payment-25); `tax_mode` is `internal` by default, so the amount asked is the amount the customer
    pays, tax included. Paddle's subscriptions are `@leyyo/billing-paddle` (decision 27).
15. **Later phases** (2026-11-21): the billing services Chargebee, Recurly, Zuora, Maxio,
    Lago, Orb and Polar are `docs/todo.md` of leyyo/common-mono items, not half-built here.
    Subscriptions with Stripe Billing, Paddle Billing and Mollie were built on 2026-12-24
    (decision 27). Payouts to third parties were built on 2026-12-23 (decision 23). Disputes and saved cards and customers were built on 2026-12-19
    (decisions 21 and 22).
16. **The provider's reference rules win** (2026-11-21): the base takes references of 1 to 64
    characters; a driver refuses what its provider cannot keep (`reference`): PayTR's
    `merchant_oid` is letters and digits only and is the payment's id, Mercado Pago takes
    `[A-Za-z0-9_-]`, Square 40 characters, Razorpay 40. The suite takes a `reference` factory for
    them.
17. **Read before an amount the provider needs** (2026-11-21): a full refund or capture without an
    amount is read first where the provider needs the amount (Square's refunds, Mollie's
    `amountRemaining`, Checkout.com's `available_to_refund`, Mercado Pago's refunds, PayTR,
    Razorpay's captures); Adyen needs the amount of every capture and refuses one without it
    (`amount`), since it cannot read a payment; its refund without an amount is a reversal since
    2026-12-19 (decision 20). Captures and voids that the provider
    answers without the payment (Checkout.com's `202`, Mollie) are followed by a read.
18. **Payouts to third parties are an area of their own** (2026-12-23, payment-13):
    - Scope: money sent from the business's balance at a provider to somebody else (PayPal
      Payouts, RazorpayX). Settling the own balance to the own bank account (Stripe payouts) is
      out: it is treasury, not a payment to a recipient.
    - A payout is not a payment: no customer pays, there is no checkout, capture or refund, and
      the recipient is the part that differs per provider. So it is not a feature of
      `PaymentBase` but its own base, `PayoutBase` (`@leyyo/payment-payout`), with its own pool
      (`payouts`), host and data source area `payout` (`leyyo.payout.*`, `PAYOUT_*`,
      `payout_operations_total`), and one workspace per driver (`payout-paypal`,
      `payout-razorpay`). It reuses the amounts, the currency tool and the notification shape of
      `@leyyo/payment`, its peer.
    - Three operations, all of every driver, so there is no feature list: `create`, `get`,
      `verify`. No cancel: PayPal cancels only an unclaimed item and RazorpayX only a queued one;
      `native` covers it.
    - The recipient is `{ kind, ... }` with the kinds `email`, `phone`, `account-id`,
      `bank-account` and `saved`; a driver lists the kinds its provider pays
      (`recipientKinds`) and the base refuses the others before the call. Errors never carry the
      recipient.
    - One payout per call. PayPal's API is batches; the driver sends a batch of one item and the
      payout's id is the batch's, so `create`, `get` and the events name the same id.
    - Paying once: the idempotency key is required on the wire (4 to 36 of `A-Z a-z 0-9 _ -`,
      what RazorpayX takes; generated when missing), every error of `create` carries it, and a
      `create` the provider failed on (5xx, a broken connection, a timeout) is
      `PayoutOutcomeUnknownError` or `PayoutTimeoutError`, never retried by the driver.
    - Five statuses: `pending`, `succeeded`, `failed`, `canceled`, `returned` (the money came
      back after it left: PayPal's `RETURNED`, `REFUNDED`, `REVERSED`, RazorpayX's `reversed`).
      Waiting states of a provider (`UNCLAIMED`, `ONHOLD`, `queued`) are `pending`, with the
      provider's word in `providerStatus`.
    - No shared driver suite yet (two drivers); `PayoutMemory` runs the data source contract of
      `@leyyo/test`.

## Drivers

Each driver's README has its options, features, what it refuses and drops, its statuses, its
webhook setup, its errors, the documents it relied on and its live test. In short:

- **Stripe**: PaymentIntents (`create`, confirmed with a `paymentMethod`), Checkout Sessions
  (`checkout`), Refunds; a form body, the secret key as a bearer token, `Idempotency-Key`;
  `Stripe-Signature` (`t`, every `v1` of a secret's roll). The order's reference goes into the
  metadata (`reference`); refunds read from `latest_charge`.
- **Adyen**: Checkout API v72; `checkout` is `POST /sessions` with `mode: hosted`, `create`
  `POST /payments` with Drop-in's data; captures and refunds are asynchronous (`received` is
  `pending`), no `get`; `cancel` (`/cancels`) and a refund of the whole payment (`/reversals`)
  answer without an amount (decision 20). Test
  environment unless `livePrefix` is given. HMAC notifications over the documented fields, checked
  per item with Adyen's published example in a test; Basic credentials of the webhook when
  configured.
- **PayPal**: Orders v2; the payment id is the order id, `checkout` the order's approve link;
  capture, void and refund read the order to find the authorization or the capture. `APPROVED`
  is `authorized` (the buyer approved; the merchant captures). Webhooks through
  `POST /v1/notifications/verify-webhook-signature`, one call per notification (decision 7).
- **Checkout.com**: `POST /payments` with `tok_` / `src_`, the Hosted Payments Page, captures,
  voids and refunds answered `202` and read back; the host from the key (`sk_sbox_` the sandbox)
  and a `prefix`; `Cko-Signature` over the raw body (no timestamp, so no replay check); amounts
  in its own digits (CLP times 100, three-decimal ones ending in 0), a refund's reason in its
  metadata (2026-12-18).
- **Checkout.com, the previous platform** (2026-11-22): a secret key `sk_test_<uuid>` or
  `sk_<uuid>` (the pattern of Checkout.com's SDK), or `platform: 'previous'`, goes without
  `Bearer` through the signer; `sk_test_` keys go to the sandbox.
- **Mollie**: the Payments API v2; `_links.checkout.href` is the hosted page, `cardToken` of
  Mollie Components is `create`; manual capture with `captureMode: manual`, release of an
  authorization, `DELETE` of an open payment; the items as `lines`; classic webhooks read the payment, next-gen ones
  (`X-Mollie-Signature`) are checked by their HMAC.
- **Square**: `POST /v2/payments` with a source id, payment links for `checkout` (the metadata on
  their order), `complete` (a partial capture lowers the amount with `UpdatePayment` first) and
  `cancel`, refunds that need an amount; `Square-Version` pinned to `2026-11-18`; the sandbox an
  option (its tokens look like production ones); `x-square-hmacsha256-signature` over the
  notification URL and the body (Square's own example in a test).
- **Braintree**: the GraphQL API (`chargePaymentMethod`, `authorizePaymentMethod`,
  `captureTransaction`, `voidTransaction`, `refundTransaction`, `node`); a required `currency`
  option, the merchant account's, since Braintree charges in it whatever the request says
  (`merchantAccounts` adds one account per other currency since 2026-12-23, payment-22); no
  `checkout` (Drop-in is in the browser); `verify` of `bt_signature` / `bt_payload` (HMAC-SHA1
  keyed with the SHA-1 of the private key, the XML read by a scan of its tags; since 2026-12-18).
- **Razorpay**: Payment Links for `checkout` (Orders need its `checkout.js`), payments, captures
  (full only) and refunds; no void; `X-Razorpay-Signature` (no timestamp).
- **Mercado Pago**: Checkout Pro preferences (`init_point`), `POST /v1/payments` with
  `<payment_method_id>:<card token>`, capture and cancel with `PUT`, refunds; `x-signature` over
  `id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, `data.id` taken from the body (the base has
  no query of a notification; `docs/todo.md` of leyyo/common-mono), then the payment is read.
- **PayTR**: the iFrame API (`get-token`, the page `odeme/guvenli/{token}`), the status query
  and refunds, each with its HMAC token; the payment id is the `merchant_oid`; the callback's hash
  covers `merchant_oid`, the salt, `status` and `total_amount` (no timestamp; the application
  answers plain `OK`).
- **Craftgate**: the checkout form, stored-card payments, post-auth captures, cancel through the
  refund API (Craftgate picks a cancel or a refund), refunds (partial only for payments with one
  transaction); its signature headers; webhooks sign four fields (`eventType`, `eventTimestamp`,
  `status`, `payloadId`), so their events carry no amount. Its docs portal needs a login; the
  official `craftgate-node-client` was the source.
- **Paddle**: one-off transactions with non-catalog prices, `checkout.url` of the account's
  default payment link, adjustments for refunds (spread over the lines for a partial one), cancel
  of a `ready` transaction; `Paddle-Signature` (`ts`, every `h1`) of `ts:body`; `Paddle-Version`
  pinned to `1`; catalog prices (`pri_`) and Paddle customers (`ctm_`) passed by their ids.
- **iyzico** (2026-11-22): the Checkout Form (`checkoutform/initialize/auth/ecom` and its
  retrieve), the payment detail, a cancel on the day, refunds v2 by the payment id (a basket of
  several items item by item, refund v1 per `paymentTransactionId`, since 2026-12-18); `IYZWSv2` of the random key, the path and the body, a new random key
  per try in `x-iyzi-rnd`; answers checked by their `signature`; `X-IYZ-SIGNATURE-V3` of the direct
  and the hosted format. No `create` or `capture`: its API payments take the card on the server
  (decision 4).
- **Amazon Pay** (2026-11-22): API v2; the button makes the Checkout Session in the browser,
  `create` updates it and answers the redirect, `capture` completes it or captures its charge;
  `AMZN-PAY-RSASSA-PSS-V2` (salt 32) over the canonical request; `signPayload` signs the button's
  payload. `verify` (2026-12-18) checks the Amazon SNS message of a notification (the certificate
  of an SNS host, cached; the topic against `snsTopicArns`), confirms a subscription, and builds
  the event from the charge, the session or the refund read from the API, never from the message.
- **WeChat Pay** (2026-11-22): API v3, Native (`code_url`) and H5 (`h5_url`) orders, the query,
  the close, domestic refunds; `WECHATPAY2-SHA256-RSA2048` with the merchant's API key, every
  answer and notification checked with WeChat Pay's public key (or a platform certificate) by
  `Wechatpay-Serial`, the time within 5 minutes; the notification's resource decrypted with the
  APIv3 key (AES-256-GCM). No sandbox exists for API v3.
- **Stripe Billing, Paddle Billing, Mollie subscriptions** (2026-12-24): the drivers of
  `@leyyo/billing`; decision 27.

18. **A currency of its own, an outcome not known** (2026-11-26, common-1365, an outside review):
    a capture or a refund whose amount is in another currency than the payment's fails with
    `PaymentCurrencyMismatchError` (422) in the base, before it is sent: Stripe, Razorpay,
    Mercado Pago, Craftgate, iyzico, PayTR and Checkout.com take the amount without its currency.
    The payment's currency comes from `paymentCurrencyOf`, a read (`get`) by default, so a partial
    capture or refund costs one more call; Braintree and WeChat Pay answer it from their one
    currency, Adyen (no `get`) is not checked. A connection that fails with any code but those of a
    connection never made (`NEVER_SENT`, also in the cause chain; turned around on 2026-12-24, it was
    a list of the codes of a broken one)
    is `PaymentOutcomeUnknownError` (502) for an operation that changes something, not
    `PaymentUnavailableError`: the provider may have done the work, so it is read before anything
    else; a refused connection, a DNS failure or a connection not made in time stays unavailable,
    and so does a read. Every HTTP driver maps `HttpClientNetworkError` through `classOfNetwork`.
    A timeout keeps its own class (`PaymentTimeoutError`), which says the same of the work.
    An answer of 500, 502 or 503 to a change is `PaymentOutcomeUnknownError` as well (2026-12-02,
    common-1597, review 2 16a-01): `mapError` turns it so whatever class the driver gave
    (`PaymentUnavailableError`, `PaymentProviderError`), and Braintree and iyzico, whose failures
    come in the body, ask `classOfFailure`. A read keeps its class, so a 502 or 503 of `get` or
    `ping` still marks an optional connection down, and a 500 of a read stays a provider error.
    An answer to a change that cannot be read is an unknown outcome too (2026-12-24): only a clear
    refusal, or a request that certainly never left, is told as such. A full refund with a key of
    the caller's own that finds nothing left is one too (`nothing-left`, `nothingLeft` of the base),
    unless the provider tells the refund of that key (its hash is in the refund's metadata); a
    refund of the same reference is only named (payment-t596 to payment-t607).

19. **A connection opens on its first operation** (2026-11-27, `dsr.3.8`): `PaymentHost` reads and
    checks the config of every connection at bootstrap, so a wrong value still stops the start,
    but makes its client only on its first operation (`verify` from the webhook route included),
    through `connections` of `@leyyo/core`; concurrent first operations share one open. A
    connection that never takes a payment costs nothing at start, and a driver's own checks at
    open (a Stripe key that is not `sk_` or `rk_`) show on that first operation. Its health check
    is `UP` with `{ connection: 'idle' }` until then. `eager` (`.configure({ eager: true })`,
    `PAYMENT_<DRIVER>_EAGER`) opens it at bootstrap, and `PAYMENT_EAGER` sets it for every payment
    connection, over both; `PaymentMemory` is eager unless told otherwise (`static defaultEager`),
    as it loads nothing. A payment connection is outbound (`static direction = 'outbound'`):
    notifications come through the HTTP server, so there is no listener key, and an inbound user
    on it is `leyyo.core.connections.inbound-on-outbound`.

20. **A change answered without the payment has no amount** (2026-12-19, payment-9):
    `Payment.amount` and `PaymentRefund.amount` are optional. Of the two forms the to-do offered
    (no amount, or a `PaymentModification` answer of its own), the optional amount was taken: a
    second answer type would make `cancel` and `refund` answer a union for every driver because
    of one provider, while an amount "when the provider tells" is what `capturedAmount` and
    `refundedAmount` already are. Every read and every `create` still has it; only Adyen leaves
    it out, for `cancel` (`POST /payments/{id}/cancels`, new) and for a refund without an amount
    (`POST /payments/{id}/reversals`, which refunds a captured payment and cancels one that is
    not; a refund with an amount stays `/refunds`). `cancel` never uses `/reversals`: a cancel
    must not give back money that was taken. The end comes with `CANCELLATION` or
    `CANCEL_OR_REFUND` (`canceled` when its `modification.action` is `cancel`). The memory driver
    keeps its payments typed with their amount (`PaymentMemoryPayment`).

21. **Disputes: an event, a read and one answer** (2026-12-19, payment-15):
    - A dispute is not a status of the payment: its event has `disputeId` and `disputeStatus`
      and never `status`, since the payment stays captured while the bank decides (Razorpay's
      payload even carries the captured payment beside the dispute). `PaymentDisputeStatus` is
      `inquiry` (the bank only asks; no money was taken back), `needs-response`, `under-review`,
      `won` and `lost`. What ends without money taken from the merchant is `won` (Stripe's
      `warning_closed`, Square's `INQUIRY_CLOSED`, Checkout.com's `canceled` and `resolved`,
      Razorpay's `closed`); what was accepted or left to expire is `lost`. A status a driver does
      not know reads as `under-review` in `getDispute` and is left out of an event.
    - `answerDispute` is `accept` or `contest` with a text of evidence, at most 5000 characters;
      files are the provider's business through `native`. A text is the one form every provider
      that takes an answer has; a provider with a lower limit refuses a longer text (`evidence`:
      Square and Checkout.com 500) instead of splitting it, and one that contests only with
      documents refuses `contest` (`action`: PayPal, Razorpay). The answer is the dispute as it
      stands afterwards, read again where the provider answers nothing (Checkout.com, PayPal).
    - Keys: Stripe takes `Idempotency-Key`; Square only on the evidence text; Checkout.com's
      Disputes API, PayPal's and Braintree's dispute mutations take none, so those drivers leave
      `answer-dispute` out of `idempotentOperations` (Razorpay lists refunds only). Braintree's
      contest is two mutations, so the driver reads the dispute first and neither adds the same
      text twice nor finalizes twice.
    - Per driver: Stripe (`charge.dispute.*`, which were read as charges before; `GET
/v1/disputes/{id}`, `/close`, `evidence[uncategorized_text]` with `submit`), Checkout.com
      (`dispute_*`; `accept`; `PUT` then `POST .../evidence`; `dispute_received` carries no
      status), Square (`dispute.*`; `accept`; `evidence-text` of `GENERIC_EVIDENCE` then
      `submit-evidence`), Braintree (the `dispute_*` kinds of its XML; `node`, `acceptDispute`,
      `createDisputeTextEvidence` and `finalizeDispute`; the legacy ids of a notification become
      global ids offline, base64 of `dispute_<id>`), PayPal (`CUSTOMER.DISPUTE.*`; `accept-claim`;
      `getDispute` reads the disputed capture for its order, the event names no payment),
      Razorpay (`payment.dispute.*`; `accept`; an open dispute in the `retrieval` phase is an
      inquiry). Events only: Adyen (`REQUEST_FOR_INFORMATION`, `NOTIFICATION_OF_CHARGEBACK`,
      `CHARGEBACK`, `CHARGEBACK_REVERSED`, `SECOND_CHARGEBACK`, `PREARBITRATION_*`; its Disputes
      API is another service with a key of its own and takes defense codes and documents) and
      Paddle (a chargeback adjustment is the dispute; Paddle, the merchant of record, answers the
      bank itself, so a chargeback is `under-review` and its reverse `won`).
    - Not built: Mollie (its chargebacks have no event that names them and no answer), Mercado
      Pago (its chargebacks topic and `GET /v1/chargebacks/{id}` were not confirmed), iyzico,
      Craftgate, PayTR, Amazon Pay and WeChat Pay (no dispute API or notification found).
      Changed 2026-12-23 (decision 25): Amazon Pay reads and answers, Mercado Pago names a
      chargeback in its events.

22. **Saved customers and methods, still without a card number** (2026-12-19, payment-16):
    - Two features, since providers differ: `saved-customers` (the provider keeps a customer:
      `saveCustomer`, `deleteCustomer`) and `saved-methods` (`saveMethod` from a token of the
      provider's browser component, `listMethods`, `deleteMethod`). Decision 4 holds: a saved
      method comes back with its kind, brand, last four digits and expiry only, what a receipt
      shows (PCI DSS allows the truncated number), and drivers ask their provider for no more.
    - Paying again is `create` with the saved method's id as `paymentMethod`, and `customerId`
      (the provider's id; `customer.id` stays the application's own) where the provider keeps
      methods below customers. The base refuses `customerId` for a driver without
      `saved-customers`, and a `saveMethod` without it for a driver with them.
    - Stripe: Customers (the own id in the metadata), PaymentMethods attached and detached, the
      customer's list; `create` sends `customer`. Square: Customers (`reference_id`), Cards
      (`cnon:` to `ccof:`), `DisableCard` as the delete; a `ccof:` id is charged only with its
      `customerId`, and `deleteCustomer` disables the cards first, since Square keeps them.
      Braintree: `createCustomer`, `vaultPaymentMethod`, the customer's `paymentMethods`,
      `deletePaymentMethodFromVault`; its customer has no field for the own id, and
      `deleteCustomer` deletes the methods first because Braintree refuses otherwise. PayPal:
      `saved-methods` only (payment tokens of the vault from an approved setup token; no
      customer API), and with it `create`, an order paid with `vault_id`. Mollie:
      `saved-customers` only; `create` with `customerId` is a `first` payment, or `recurring`
      with a mandate id; `saved-methods` is not listed, because a mandate is made only by a first
      payment or from an IBAN, which is account data.
    - Not built: Craftgate's card storage (`POST /payment/v1/cards` takes the card number, which
      decision 4 rules out; its stored cards are still charged as `cardUserKey:cardToken`),
      Adyen's and Checkout.com's stored payment methods, Mercado Pago's customers and cards,
      iyzico's card storage. Changed 2026-12-23 (decision 24): Adyen, Checkout.com and Mercado
      Pago are built.
    - A delete carries no idempotency key (it is safe to repeat), but a 500, 502 or 503 on it is
      an unknown outcome like any other change.

23. **Saved methods where the provider differs from the contract** (2026-12-23, payment-16; the
    choices below are the agent's of that round, not the user's):
    - Checkout.com fits as it is: `saved-customers` (`/customers`; the own id in the metadata as
      `reference`; a delete takes the instruments along) and `saved-methods` (`/instruments` from
      a `tok_`, the customer's `instruments`, a `src_` id paid with `customer.id`). No
      idempotency key: these endpoints are not among the ones that take `Cko-Idempotency-Key`.
    - Adyen keeps no customers: a stored payment method lives under `shopperReference`, the
      merchant's own id. So it has `saved-methods` only, `customerId` of `saveMethod`,
      `listMethods` and `deleteMethod` is that own id, and a payment with a stored method takes
      its shopper from `customer.id`, since the base refuses `customerId` on `create` for a
      driver without customers. A fake `saveCustomer` that calls nothing was not taken: a feature
      says what the provider keeps. The option `storedMethodModel` is Adyen's
      `recurringProcessingModel` (`CardOnFile` by default).
    - Mercado Pago keeps customers and cards (`saved-customers`, `saved-methods`), but a saved
      card is not paid by its id: Mercado Pago keeps no security code, so its card form makes a
      new token from the card and the code typed again, and `create` takes that token with
      `customerId`. The driver lists `saved-methods` all the same: the cards are kept, listed and
      erased through the same calls, and the README says how to pay. Its customer has no field
      for the own id (no `reference`, like Braintree); `deleteCustomer` deletes the cards first.
      `DELETE /v1/customers/{id}` comes from Mercado Pago's SDK, its reference does not list it.
    - `paymentSuite` got two options for them: `methodOwnerOnSave` (the owner passed to
      `saveMethod` and `deleteMethod` by a driver without customers) and `savedPaymentMethod`
      (what `create` takes when it is not the saved method's id).
    - Not built: iyzico (`POST /cardstorage/card` takes the card number, which decision 4 rules
      out; saving a card through its Checkout Form is on request and not in its public docs, and
      neither the initialize nor the retrieve of the form documents `cardUserKey`), Craftgate
      (as before: its card API takes the card number).
    - Mercado Pago's national id (payment-24): the option `identificationType` names the type
      `customer.nationalId` is sent as. The type is not guessed from the country or the length:
      Mercado Pago's docs list the types only per account (`GET /v1/identification_types`).

24. **Disputes of the drivers left: only what the provider's docs settle** (2026-12-23,
    payment-15; the agent's choices of that round):
    - Amazon Pay: `get-dispute` and `answer-dispute` over its Dispute API
      (`GET /v2/disputes/{id}`, `PATCH` for an accept, `POST .../contest` with a text of the
      evidence type `Other`), mapped from `state`, `reasonCode` and `resolution` by its state
      table; `NoFault` stays `under-review`, since nothing says who keeps the money. No dispute
      event: nothing says that the `ObjectId` of a `CHARGEBACK` notification is a dispute's id.
    - Mercado Pago: a notification of `topic_chargebacks_wh` is an event with `disputeId` and
      `paymentId` and no `disputeStatus`. No `get-dispute`: `GET /v1/chargebacks/{id}` has no
      status, and its docs give `coverage_applied` two meanings (the outcome in the guide, the
      coverage in the reference, whose example has it `true` while the documentation is still
      `pending`). No `answer-dispute`: an answer is files only.
    - Adyen stays with events only: its Disputes API reads no dispute, defends only with
      documents under a defense reason code, and its live address is not in its docs; an accept
      alone would answer a status the API never told.
    - Mollie: the Chargebacks API has no status and no answer; the Disputes API and the
      `chargeback.*` and `dispute.*` events are in private beta, on request.
    - iyzico and PayTR have no dispute API or notification in their docs; Craftgate's docs need a
      login; WeChat Pay's consumer complaints are a customer-service channel, not a dispute over
      money taken back.

25. **A connection attached after `PaymentHost.connect` ran** (2026-12-23, record-39):
    A connection attached after `PaymentHost.connect` ran (decided by proposal 2026-12-23, by the
    session that works the todo, not by the user yet; record-39; the same design as `CacheHost` of
    cache-mono and `SearchHost` of search-mono): the host opens what is attached late, instead of
    the application declaring `before: [PaymentHost]` on its hook (which works, and stays allowed).
    Before, such a connection was never registered with `connections`, had no health check, was
    never opened when eager, and its first operation failed as unavailable. The pool tells the host
    of every attach through the pool's own watch, `payments.$leyyo.watch` (`createAttachWatch` of
    `@leyyo/core` 2.0.269, the floor of `@leyyo/payment` since; the host watches from the moment it
    took its list until its shutdown hook). The host registers it with `connections` in the attach
    itself, so its first operation opens it (one shared open) whichever hook uses it first, and
    gives it its health check, `payment-<name>`; reading its config and `connections.start` (the
    open of an eager one) run in the background. `PaymentHost.connectLate`, a hook of `ready` and of
    `verify` (after every ready hook), waits for them and throws the first failure, so a wrong
    config or an eager required one that cannot open fails the start with its own error, never
    silently. After `verify` nothing waits: the failure is logged as an error (`a payment connection
attached after the start failed`) and the operation fails with it; the next one tries again. The
    shutdown hook closes everything attached, late ones included, and ends the watch: one attached
    after it is not opened. Not covered: a host that is itself first loaded inside a hook (a plain
    `import()` with no static import of `@leyyo/payment` anywhere) has no bootstrap hook in that
    start, so nothing watches. Known limit, kept on purpose (record-39): a connection attached while
    the application runs gets no decorated classes; what the start binds to the connections it finds
    is not bound again. Tests: payment-t489 … payment-t491
    (`workspaces/base/test/late-attach.test.ts`, on the fake driver).

26. **Marketplaces: splits on the port there is, with a fee per seller** (2026-12-24, payment-14;
    decided by proposal (2026-12-24), by the agent that built it, not by the user yet):
    - **The shape.** `splits` on an order, a capture and a refund, each with `seller`, `amount`,
      `fee` and `reference` (the last two optional): `amount` is the seller's and `fee` the platform's
      of that seller's sale. The
      base checks them once (each seller once, one currency, `amount` and `fee` of all adding up to
      the amount; a capture or a refund with splits needs its amount) and hands drivers `WireSplit`
      with the `total` of each. Two features: `splits`, and `release-split` for `releaseSplit`.
    - **A fee per seller**, not one `platformFee` of the payment (rejected): PayPal, iyzico and
      Craftgate need the gross price of each seller's sale, which one total cannot tell; Stripe has one
      seller and Adyen takes the sum, so both follow from the fees.
    - **Not on the items** (rejected): Stripe, Adyen and PayPal share an amount, not lines. iyzico and
      Craftgate share lines, so their driver makes one line of each split and refuses `items` beside
      them, rather than guess whose line is whose.
    - **No port of its own** (rejected): a split payment is read, captured, refunded and notified like
      any other; a second port would repeat the first.
    - **Several sellers on Stripe are held until `releaseSplit`** (2026-12-24, by proposal; first
      rejected, since transfers come after the charge, no refund reverses them and they can fail after
      the customer paid). As a held share this fits the port: the platform has the money, `releaseSplit`
      makes the transfer, `holdSplit` reverses it, a refund takes back what a seller got above the
      rest. Nothing is kept in the application: the shares are in the PaymentIntent's metadata, what a
      refund took from whom in the refund's, what a seller has in the transfers of the
      `transfer_group`. The key of a transfer is made of what was moved before, so two calls at once
      send one key; a failure Stripe saved for that key (`Idempotent-Replayed`) is tried under the
      next one, never one of Stripe's side. Transfers made by the driver at the payment (rejected): a
      payment page has no call after the customer paid. One seller stays a destination charge, paid
      at once, where `releaseSplit` does nothing, so an application may always call it.
    - **One seller on PayPal**: an order of several may complete for some of them only, which no
      `PaymentStatus` tells.
    - **A refund or a captured part without `splits` is the provider's rule**, told in each README. The
      base cannot refuse it (it does not know that a payment was split without a read), and a driver
      that chose who pays would move money nobody asked it to. What a provider cannot do as asked is
      refused: a fee out of proportion on Stripe, any fee of a refund on iyzico and Craftgate, whose
      documents do not tell how they divide a refund.
    - **`releaseSplit` is one seller a call**, so it is never half done; one released before is left.
      `holdSplit` (feature `hold-split`, 2026-12-24, by proposal) takes a release back on iyzico and
      Craftgate; whether a payout that began can be stopped is the provider's answer, since neither
      tells the limit. PayPal's `DELAYED` is not there (its guide does not show the answer of the
      release).
    - **No onboarding of sellers**: Stripe's account links, Adyen's legal entities, PayPal's partner
      referrals, iyzico's and Craftgate's sub-merchant records have nothing in common but the word.
    - Sources and what each driver refuses are in the driver READMEs. Nothing was run against a real
      account. Tests: payment-t494 … payment-t505, payment-t538 … payment-t540.

27. **Subscriptions are an area of their own: `@leyyo/billing`** (2026-12-24, payment-12; the area,
    the three drivers and the scope are the user's order; every point below was decided by the agent
    that built it, not by the user yet):
    - **Not a feature of `PaymentBase`.** A subscription lives for years, is changed and paused, and
      makes many payments. Like the payouts it has its own base, pool (`billings`), host and area
      (`leyyo.billing.*`, `BILLING_*`, `billing_operations_total`). It reuses the amounts, the
      currency tool and the notification shape of `@leyyo/payment`, its peer.
    - **The provider owns the state.** Prices are named by the provider's ids; there is no catalog,
      no renewal, no retry of a failed payment and no table. An application that wants a copy writes
      it from the notifications.
    - **Features, partial ones too.** The providers differ more than in payments (Paddle cannot
      subscribe on the server, Mollie has no checkout), so nearly everything is a feature, and a part
      of a request has its own (`trial`, `coupon`, `quantities`, `pause-at-period-end`, ...). The base
      refuses a missing one with `BillingUnsupportedError` before any call.
    - **`cancel` and `pause` always say `at`**: `now` cannot be taken back, so it is never a default.
    - **`change` gives the whole list** of items after the change, not a difference: the same call
      gives the same result. Paddle works that way; the Stripe driver reads the subscription and
      sends the difference. A price that stays keeps its quantity.
    - **Proration** is `now`, `next-invoice` (the default) or `none`: what both providers have. The
      other modes of Paddle bill a full period and have no counterpart.
    - **`resume` undoes a pause or a scheduled cancel**: both mean "go on". One that runs is answered
      as it is; one that is over is refused, since a new subscription is another contract.
    - **Statuses**: eight. `unpaid` is apart from `past-due` (the provider stopped trying), `ended`
      from `canceled` (nobody canceled it). A status a driver does not know is `incomplete`, which gives
      no access, with the provider's word in `providerStatus`.
    - **Mollie's id is `cst_...:sub_...`**, since every path of Mollie needs the customer and the port
      takes one id. **Its plan is given with the request** (`inline-plans`), since it has no catalog.
    - **Mollie's webhook reads the payment and the subscription**: two calls per notification, since
      Mollie tells nothing when a subscription is canceled after failed payments.
    - **`transaction.completed`, not `transaction.paid`**, is Paddle's `invoice-paid`: both come for
      one payment, and one event must not come out twice.
    - **`Stripe-Version` is pinned** (an option), unlike in `@leyyo/payment-stripe`: the period moved
      from the subscription to its items and the subscription of an invoice under `parent` between
      versions, so an account's default would decide what the driver can read.
    - **The wire tools of Stripe and Paddle** (`stripeWire`, `paddleWire`: forms, digits, signatures)
      moved out of the payment drivers' classes into files of their own, exported, and the billing
      drivers have the payment drivers as peers. A copy (rejected) would have two signature checks to
      keep right; a package of its own (rejected) is one more to install for two files.
    - **`list` reads at most 1000** subscriptions; a customer with more is not a customer.
    - **The suite is `@leyyo/payment-testing/billing`**, an entry of its own, so a payment driver's
      tests need no `@leyyo/billing`.
    - **`@BillingWebhook` is an entry of `@leyyo/payment-http`** (`/billing`, second round), like the
      suite: `@leyyo/billing` is an optional peer there, so a payment route loads none of it.
    - **Not there**: schedules, one-off charges on a subscription, metadata beyond the reference.
    - **Usage** (second round, 2026-12-24): `recordUsage` sends one number for a customer and a meter,
      and the price is named with `isMetered`, since nothing in a price id says that it takes no
      quantity and a read of the price before each checkout is a call for a thing the caller knows.
      Only positive values with 6 decimals: what Stripe does with a zero or a negative one is not
      documented. No adding up in the driver: a sum in memory is lost with the process, so the
      application adds up where it counts. Only Stripe has it.
    - Sources are in the driver READMEs. Nothing was run against a real account. Tests: payment-t507
      … payment-t532.

## `@PaymentWebhook` on a controller under a method's `@Public()` (2026-12-24)

- With `@leyyo/core` 2.0.277 an opener (`@Public` of `@leyyo/security`) drops the rules that ask
  for a caller of the levels above it and never a rule tagged `secures-itself`, whatever level it
  was put on. Before, `@PaymentWebhook` on a controller with `@Public()` on a method left that
  route without its signature check, silently.
- Nothing changed in `@leyyo/payment-http` but its floor of `@leyyo/core` (`^2.0.277`), the README
  and the tests that pin it with the real decorator and a stand-in of the opener (payment-t492 on
  the controller, payment-t493 beside the rule on the route;
  `workspaces/http/test/opener.test.ts`, on `PaymentMemory`).
- The README said `@Public()` goes next to the rule on an application that secures every route;
  that starts only with `@leyyo/security` 2.0.49 or later (up to 2.0.48 its start check stopped
  with `leyyo.security.auth.no-authentication`), and the README says so now.
