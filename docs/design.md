# Design

Payment providers of the Leyyo platform: the APIs of payment gateways, in the same shape as the
other leyyo data-source repos (`dsr`) and as leyyo/email-mono and leyyo/sms-mono: a named
connection set up with `.configure(...)`, opened on its first operation (at start when it is
eager) and closed by the lifecycle, in a pool and in DI,
with a health check, metrics and mapped errors. Decided 2026-11-21.

## Packages

| Folder                   | Package                      | Class                | Library                                        | State |
| ------------------------ | ---------------------------- | -------------------- | ---------------------------------------------- | ----- |
| `workspaces/base`        | `@leyyo/payment`             | `PaymentBase`        | none                                           | built |
| `workspaces/stripe`      | `@leyyo/payment-stripe`      | `PaymentStripe`      | `HttpClient` (no SDK)                          | built |
| `workspaces/adyen`       | `@leyyo/payment-adyen`       | `PaymentAdyen`       | `HttpClient` (no SDK)                          | built |
| `workspaces/paypal`      | `@leyyo/payment-paypal`      | `PaymentPaypal`      | `HttpClient`, `oidcClientCredentials` (no SDK) | built |
| `workspaces/checkoutcom` | `@leyyo/payment-checkoutcom` | `PaymentCheckoutcom` | `HttpClient` (no SDK)                          | built |
| `workspaces/mollie`      | `@leyyo/payment-mollie`      | `PaymentMollie`      | `HttpClient` (no SDK)                          | built |
| `workspaces/square`      | `@leyyo/payment-square`      | `PaymentSquare`      | `HttpClient` (no SDK)                          | built |
| `workspaces/braintree`   | `@leyyo/payment-braintree`   | `PaymentBraintree`   | `HttpClient` over its GraphQL API (no SDK)     | built |
| `workspaces/razorpay`    | `@leyyo/payment-razorpay`    | `PaymentRazorpay`    | `HttpClient` (no SDK)                          | built |
| `workspaces/mercadopago` | `@leyyo/payment-mercadopago` | `PaymentMercadopago` | `HttpClient` (no SDK)                          | built |
| `workspaces/paytr`       | `@leyyo/payment-paytr`       | `PaymentPaytr`       | `HttpClient`                                   | built |
| `workspaces/craftgate`   | `@leyyo/payment-craftgate`   | `PaymentCraftgate`   | `HttpClient` (no SDK)                          | built |
| `workspaces/paddle`      | `@leyyo/payment-paddle`      | `PaymentPaddle`      | `HttpClient` (no SDK)                          | built |
| `workspaces/iyzico`      | `@leyyo/payment-iyzico`      | `PaymentIyzico`      | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/amazonpay`   | `@leyyo/payment-amazonpay`   | `PaymentAmazonpay`   | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/wechatpay`   | `@leyyo/payment-wechatpay`   | `PaymentWechatpay`   | `HttpClient` and its signer (no SDK)           | built |
| `workspaces/http`        | `@leyyo/payment-http`        | `@PaymentWebhook`    | `@leyyo/server` (`HttpRequest.rawBody`)        | built |

Alipay+ and the Turkish banks' virtual POS have no package; why is in the decisions below and in
`docs/todo.md` of leyyo/common-mono.

## The base

- `PaymentBase<N, O, C>` has seven operations besides `connect`, `close` and `ping`: `create`,
  `checkout`, `get`, `capture`, `cancel`, `refund` and `verify`. Every operation checks its request
  and builds a wire form (`WireCreate`, `WireCheckout`, ...) before the driver sees it; an invalid
  request (`PaymentInvalidError`, 400, with the `field`) never reaches a provider, never costs
  money and never changes the state of the connection.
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
   none; PayPal: HUF, JPY and TWD with none). A provider that wants a JSON number (Mercado Pago,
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
7. **Notifications are verified by the connection** (2026-11-21, changed from "a pure function
   over the headers and the raw body"): `verify({ headers, body })` is an operation of the
   connection, since its secrets live in the connection's config and three providers cannot be
   verified offline: PayPal (its verification API; its offline check needs a certificate
   downloaded from a URL the notification names), Mollie (classic webhooks carry only the id; the
   payment is read from the API) and Mercado Pago (it signs only the id; the payment is read after
   the signature is checked). It has no dependency on a server: the application hands it the raw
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
    prices; `tax_mode` is `internal` by default, so the amount asked is the amount the customer
    pays, tax included. Paddle's subscriptions are with the other billing work (decision 15).
15. **Later phases** (2026-11-21): subscriptions and billing (Stripe Billing, Paddle Billing,
    Mollie subscriptions, Chargebee, Recurly, Zuora, Maxio, Lago, Orb, Polar: the scope of Laravel
    Cashier), payouts, marketplaces and split payments, disputes, saved cards and customers are
    `docs/todo.md` of leyyo/common-mono items, not half-built here.
16. **The provider's reference rules win** (2026-11-21): the base takes references of 1 to 64
    characters; a driver refuses what its provider cannot keep (`reference`): PayTR's
    `merchant_oid` is letters and digits only and is the payment's id, Mercado Pago takes
    `[A-Za-z0-9_-]`, Square 40 characters, Razorpay 40. The suite takes a `reference` factory for
    them.
17. **Read before an amount the provider needs** (2026-11-21): a full refund or capture without an
    amount is read first where the provider needs the amount (Square's refunds, Mollie's
    `amountRemaining`, Checkout.com's `available_to_refund`, Mercado Pago's refunds, PayTR,
    Razorpay's captures); Adyen needs the amount of every capture and refund and refuses one
    without it (`amount`), since it cannot read a payment. Captures and voids that the provider
    answers without the payment (Checkout.com's `202`, Mollie) are followed by a read.

## Drivers

Each driver's README has its options, features, what it refuses and drops, its statuses, its
webhook setup, its errors, the documents it relied on and its live test. In short:

- **Stripe**: PaymentIntents (`create`, confirmed with a `paymentMethod`), Checkout Sessions
  (`checkout`), Refunds; a form body, the secret key as a bearer token, `Idempotency-Key`;
  `Stripe-Signature` (`t`, every `v1` of a secret's roll). The order's reference goes into the
  metadata (`reference`); refunds read from `latest_charge`.
- **Adyen**: Checkout API v72; `checkout` is `POST /sessions` with `mode: hosted`, `create`
  `POST /payments` with Drop-in's data; captures and refunds are asynchronous (`received` is
  `pending`), no `get` and no `cancel` (a cancel answers no amount; `docs/todo.md` of leyyo/common-mono). Test
  environment unless `livePrefix` is given. HMAC notifications over the documented fields, checked
  per item with Adyen's published example in a test; Basic credentials of the webhook when
  configured.
- **PayPal**: Orders v2; the payment id is the order id, `checkout` the order's approve link;
  capture, void and refund read the order to find the authorization or the capture. `APPROVED`
  is `authorized` (the buyer approved; the merchant captures). Webhooks through
  `POST /v1/notifications/verify-webhook-signature`, one call per notification (decision 7).
- **Checkout.com**: `POST /payments` with `tok_` / `src_`, the Hosted Payments Page, captures,
  voids and refunds answered `202` and read back; the host from the key (`sk_sbox_` the sandbox)
  and a `prefix`; `Cko-Signature` over the raw body (no timestamp, so no replay check).
- **Checkout.com, the previous platform** (2026-11-22): a secret key `sk_test_<uuid>` or
  `sk_<uuid>` (the pattern of Checkout.com's SDK), or `platform: 'previous'`, goes without
  `Bearer` through the signer; `sk_test_` keys go to the sandbox.
- **Mollie**: the Payments API v2; `_links.checkout.href` is the hosted page, `cardToken` of
  Mollie Components is `create`; manual capture with `captureMode: manual`, release of an
  authorization, `DELETE` of an open payment; classic webhooks read the payment, next-gen ones
  (`X-Mollie-Signature`) are checked by their HMAC.
- **Square**: `POST /v2/payments` with a source id, payment links for `checkout`, `complete` and
  `cancel`, refunds that need an amount; `Square-Version` pinned to `2026-11-18`; the sandbox an
  option (its tokens look like production ones); `x-square-hmacsha256-signature` over the
  notification URL and the body (Square's own example in a test).
- **Braintree**: the GraphQL API (`chargePaymentMethod`, `authorizePaymentMethod`,
  `captureTransaction`, `voidTransaction`, `refundTransaction`, `node`); a required `currency`
  option, the merchant account's, since Braintree charges in it whatever the request says; no
  `checkout` (Drop-in is in the browser) and no `verify` (its webhooks are XML; `docs/todo.md` of leyyo/common-mono).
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
  of a `ready` transaction; `Paddle-Signature` (`ts`, every `h1`) of `ts:body`.
- **iyzico** (2026-11-22): the Checkout Form (`checkoutform/initialize/auth/ecom` and its
  retrieve), the payment detail, a cancel on the day, refunds v2 by the payment id (a basket of
  several items is refused); `IYZWSv2` of the random key, the path and the body, a new random key
  per try in `x-iyzi-rnd`; answers checked by their `signature`; `X-IYZ-SIGNATURE-V3` of the direct
  and the hosted format. No `create` or `capture`: its API payments take the card on the server
  (decision 4).
- **Amazon Pay** (2026-11-22): API v2; the button makes the Checkout Session in the browser,
  `create` updates it and answers the redirect, `capture` completes it or captures its charge;
  `AMZN-PAY-RSASSA-PSS-V2` (salt 32) over the canonical request; `signPayload` signs the button's
  payload. No `verify`: its notifications come through Amazon SNS (`docs/todo.md` of leyyo/common-mono).
- **WeChat Pay** (2026-11-22): API v3, Native (`code_url`) and H5 (`h5_url`) orders, the query,
  the close, domestic refunds; `WECHATPAY2-SHA256-RSA2048` with the merchant's API key, every
  answer and notification checked with WeChat Pay's public key (or a platform certificate) by
  `Wechatpay-Serial`, the time within 5 minutes; the notification's resource decrypted with the
  APIv3 key (AES-256-GCM). No sandbox exists for API v3.

18. **A currency of its own, an outcome not known** (2026-11-26, common-1365, an outside review):
    a capture or a refund whose amount is in another currency than the payment's fails with
    `PaymentCurrencyMismatchError` (422) in the base, before it is sent: Stripe, Razorpay,
    Mercado Pago, Craftgate, iyzico, PayTR and Checkout.com take the amount without its currency.
    The payment's currency comes from `paymentCurrencyOf`, a read (`get`) by default, so a partial
    capture or refund costs one more call; Braintree and WeChat Pay answer it from their one
    currency, Adyen (no `get`) is not checked. A connection that breaks after the request left
    (`ECONNRESET`, `ECONNABORTED`, `EPIPE`, `ETIMEDOUT`, `UND_ERR_SOCKET`, also in the cause chain)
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
