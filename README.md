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

░█████████████  ░███████ ░████████  ░███████
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██░██    ░██░██    ░██░██    ░██
░██   ░██   ░██ ░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

_Common interfaces and providers for accessing payment services._

# @leyyo/payment-mono

Payment providers of the Leyyo platform for Node.js: one-off payments, hosted checkouts, refunds
and verified webhooks of the global and regional payment gateways, as named connections in the DI
layer. The platform never takes a card number: a payment is made on the provider's hosted page or
with a token its browser component made (payment-t123, payment-t236).

Workspaces (each versions on its own):

| Workspace                                                                                         | Package                                                                                          | What it has                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [base](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/base)                       | [`@leyyo/payment`](https://www.npmjs.com/package/@leyyo/payment)                                 | `PaymentBase`, the setup, pool, host, request checks, ISO 4217 amounts, webhook helpers, errors, metrics; `PaymentMemory` under `/testing`                                        |
| [testing](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/testing)                 | [`@leyyo/payment-testing`](https://www.npmjs.com/package/@leyyo/payment-testing)                 | `paymentSuite`, the behaviour every driver must have, on Vitest; a dev dependency of tests only                                                                                   |
| [stripe](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/stripe)                   | [`@leyyo/payment-stripe`](https://www.npmjs.com/package/@leyyo/payment-stripe)                   | `PaymentStripe`: PaymentIntents, Checkout Sessions, Refunds, `Stripe-Signature`                                                                                                   |
| [http](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/http)                       | [`@leyyo/payment-http`](https://www.npmjs.com/package/@leyyo/payment-http)                       | `@PaymentWebhook`: a route of `@leyyo/server` that takes the verified notifications of a connection, with the answer its provider requires                                        |
| [adyen](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/adyen)                     | [`@leyyo/payment-adyen`](https://www.npmjs.com/package/@leyyo/payment-adyen)                     | `PaymentAdyen`: Checkout API v72 sessions, payments, captures, refunds, HMAC notifications                                                                                        |
| [paypal](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/paypal)                   | [`@leyyo/payment-paypal`](https://www.npmjs.com/package/@leyyo/payment-paypal)                   | `PaymentPaypal`: Orders v2 with an OAuth token, captures, voids, refunds, verified webhooks                                                                                       |
| [checkoutcom](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/checkoutcom)         | [`@leyyo/payment-checkoutcom`](https://www.npmjs.com/package/@leyyo/payment-checkoutcom)         | `PaymentCheckoutcom`: Payments, the Hosted Payments Page, `Cko-Signature`                                                                                                         |
| [mollie](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/mollie)                   | [`@leyyo/payment-mollie`](https://www.npmjs.com/package/@leyyo/payment-mollie)                   | `PaymentMollie`: the Payments API v2, its hosted checkout, captures, refunds, webhooks                                                                                            |
| [square](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/square)                   | [`@leyyo/payment-square`](https://www.npmjs.com/package/@leyyo/payment-square)                   | `PaymentSquare`: Payments, payment links, refunds, HMAC webhooks                                                                                                                  |
| [braintree](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/braintree)             | [`@leyyo/payment-braintree`](https://www.npmjs.com/package/@leyyo/payment-braintree)             | `PaymentBraintree`: the GraphQL API for charges, captures, voids, refunds                                                                                                         |
| [razorpay](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/razorpay)               | [`@leyyo/payment-razorpay`](https://www.npmjs.com/package/@leyyo/payment-razorpay)               | `PaymentRazorpay`: Payment Links, payments, captures, refunds, signed webhooks                                                                                                    |
| [mercadopago](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/mercadopago)         | [`@leyyo/payment-mercadopago`](https://www.npmjs.com/package/@leyyo/payment-mercadopago)         | `PaymentMercadopago`: Checkout Pro preferences, payments, refunds, `x-signature`                                                                                                  |
| [paytr](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/paytr)                     | [`@leyyo/payment-paytr`](https://www.npmjs.com/package/@leyyo/payment-paytr)                     | `PaymentPaytr`: the iFrame API, status queries, refunds, hashed callbacks                                                                                                         |
| [craftgate](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/craftgate)             | [`@leyyo/payment-craftgate`](https://www.npmjs.com/package/@leyyo/payment-craftgate)             | `PaymentCraftgate`: the checkout form, stored-card payments, post-auth, refunds, signed webhooks                                                                                  |
| [paddle](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/paddle)                   | [`@leyyo/payment-paddle`](https://www.npmjs.com/package/@leyyo/payment-paddle)                   | `PaymentPaddle`: one-off Billing transactions with Paddle Checkout, adjustments, `Paddle-Signature`                                                                               |
| [iyzico](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/iyzico)                   | [`@leyyo/payment-iyzico`](https://www.npmjs.com/package/@leyyo/payment-iyzico)                   | `PaymentIyzico`: the Checkout Form, payment details, cancels, refunds v2, `X-IYZ-SIGNATURE-V3`                                                                                    |
| [payout](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/payout)                   | [`@leyyo/payment-payout`](https://www.npmjs.com/package/@leyyo/payment-payout)                   | `PayoutBase`: payouts to third parties (create, get, verified webhooks), its pool, host, errors, metrics; `PayoutMemory` under `/testing`                                         |
| [payout-paypal](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/payout-paypal)     | [`@leyyo/payment-payout-paypal`](https://www.npmjs.com/package/@leyyo/payment-payout-paypal)     | `PayoutPaypal`: PayPal Payouts v1, a batch of one item to an e-mail, a phone or a PayPal id                                                                                       |
| [payout-razorpay](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/payout-razorpay) | [`@leyyo/payment-payout-razorpay`](https://www.npmjs.com/package/@leyyo/payment-payout-razorpay) | `PayoutRazorpay`: RazorpayX payouts to a fund account or a bank account, `X-Payout-Idempotency`                                                                                   |
| [amazonpay](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/amazonpay)             | [`@leyyo/payment-amazonpay`](https://www.npmjs.com/package/@leyyo/payment-amazonpay)             | `PaymentAmazonpay`: API v2 Checkout Sessions, charges, captures, refunds, signed requests                                                                                         |
| [wechatpay](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/wechatpay)             | [`@leyyo/payment-wechatpay`](https://www.npmjs.com/package/@leyyo/payment-wechatpay)             | `PaymentWechatpay`: API v3 Native and H5 orders, closes, refunds, verified notifications                                                                                          |
| [billing](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/billing)                 | [`@leyyo/billing`](https://www.npmjs.com/package/@leyyo/billing)                                 | `BillingBase`: subscriptions (subscribe, checkout, change, pause, cancel, invoices, portal, verified webhooks), its pool, host, errors, metrics; `BillingMemory` under `/testing` |
| [billing-stripe](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/billing-stripe)   | [`@leyyo/billing-stripe`](https://www.npmjs.com/package/@leyyo/billing-stripe)                   | `BillingStripe`: Stripe Billing subscriptions, Checkout Sessions, invoices, the customer portal                                                                                   |
| [billing-paddle](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/billing-paddle)   | [`@leyyo/billing-paddle`](https://www.npmjs.com/package/@leyyo/billing-paddle)                   | `BillingPaddle`: Paddle Billing subscriptions through Paddle Checkout, transactions as invoices, the customer portal                                                              |
| [billing-mollie](https://github.com/leyyo-dev/payment-mono/tree/main/workspaces/billing-mollie)   | [`@leyyo/billing-mollie`](https://www.npmjs.com/package/@leyyo/billing-mollie)                   | `BillingMollie`: Mollie subscriptions on a mandate, their payments, webhooks read back                                                                                            |

Every driver goes through `HttpClient` of `@leyyo/http`; none uses a vendor SDK.

## Operations of the drivers

`✓` the driver has it; `·` it does not (`PaymentUnsupportedError` before any call; the driver's
README says why).

| Driver       | create | checkout | get | capture | partial capture | cancel | refund | partial refund | verify |
| ------------ | :----: | :------: | :-: | :-----: | :-------------: | :----: | :----: | :------------: | :----: |
| Stripe       |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Adyen        |   ✓    |    ✓     |  ·  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| PayPal       |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Checkout.com |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Mollie       |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Square       |   ✓    |    ✓     |  ✓  |    ✓    |        ·        |   ✓    |   ✓    |       ✓        |   ✓    |
| Braintree    |   ✓    |    ·     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Razorpay     |   ·    |    ✓     |  ✓  |    ✓    |        ·        |   ·    |   ✓    |       ✓        |   ✓    |
| Mercado Pago |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| PayTR        |   ·    |    ✓     |  ✓  |    ·    |        ·        |   ·    |   ✓    |       ✓        |   ✓    |
| Craftgate    |   ✓    |    ✓     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| Paddle       |   ·    |    ✓     |  ✓  |    ·    |        ·        |   ✓    |   ✓    |       ✓        |   ✓    |
| iyzico       |   ·    |    ✓     |  ✓  |    ·    |        ·        |   ✓    |   ✓    |       ✓        |   ✓    |
| Amazon Pay   |   ✓    |    ·     |  ✓  |    ✓    |        ✓        |   ✓    |   ✓    |       ✓        |   ✓    |
| WeChat Pay   |   ·    |    ✓     |  ✓  |    ·    |        ·        |   ✓    |   ✓    |       ✓        |   ✓    |

PayPal's `create` pays with a saved method only. Adyen keeps methods under the merchant's own
id of the customer; Mercado Pago pays a saved card with a new token of its card form, and its
dispute event names the chargeback without a status (2026-12-23). Disputes and what is kept at
the provider (2026-12-19; `event` means the driver's `verify` names a dispute in its events, `accept` that
`answerDispute` takes only that action):

| Driver       | dispute events | get-dispute | answer-dispute | saved-customers | saved-methods |
| ------------ | :------------: | :---------: | :------------: | :-------------: | :-----------: |
| Stripe       |       ✓        |      ✓      |       ✓        |        ✓        |       ✓       |
| Adyen        |       ✓        |      ·      |       ·        |        ·        |       ✓       |
| PayPal       |       ✓        |      ✓      |     accept     |        ·        |       ✓       |
| Checkout.com |       ✓        |      ✓      |       ✓        |        ✓        |       ✓       |
| Mollie       |       ·        |      ·      |       ·        |        ✓        |       ·       |
| Square       |       ✓        |      ✓      |       ✓        |        ✓        |       ✓       |
| Braintree    |       ✓        |      ✓      |       ✓        |        ✓        |       ✓       |
| Razorpay     |       ✓        |      ✓      |     accept     |        ·        |       ·       |
| Mercado Pago |       ✓        |      ·      |       ·        |        ✓        |       ✓       |
| Paddle       |       ✓        |      ·      |       ·        |        ·        |       ·       |
| Amazon Pay   |       ·        |      ✓      |       ✓        |        ·        |       ·       |

The other drivers have none of them yet.

A payment shared among the sellers of a marketplace (`splits`, 2026-12-24): Stripe (Connect,
several, with `release-split`), Adyen (for Platforms, several), PayPal (platform payments, one), Craftgate and iyzico
(sub-merchants, several, with `release-split`); the README of `@leyyo/payment` has the table of what
each takes. The decisions of the base and of each driver are in
`docs/design.md`; the providers without a driver (Alipay+, the Turkish banks' virtual POS), the
billing services without a driver (Chargebee, Recurly, Zuora, Maxio, Lago, Orb, Polar) and the open work are in `docs/todo.md` of
leyyo/common-mono.

## Subscriptions

`@leyyo/billing` is an area of its own next to the payments (2026-12-24): a customer subscribes to
the prices of Stripe Billing or Paddle Billing or to a plan at Mollie, and the application follows
the subscription through one set of statuses and events. The provider owns prices, renewals and
retries; Leyyo keeps nothing. The table of what each provider has is in the README of
`@leyyo/billing`.

## Apple Pay and Google Pay

They are methods of the gateways, not drivers (`docs/design.md` decision 13):

- Turn them on at the gateway (Stripe's payment methods, Adyen's Customer Area, Checkout.com,
  Braintree's Control Panel, Square, Mollie). The hosted pages (`checkout`) show them then.
- Apple Pay on the web needs every domain that shows it registered with the gateway: serve the
  gateway's file at `/.well-known/apple-developer-merchantid-domain-association`. The gateway's
  Apple merchant id is used unless the merchant brings its own certificate.
- Google Pay needs the gateway's `gateway` and `gatewayMerchantId` in its tokenization spec when
  the application runs Google Pay's script itself, and the approval of the Google Pay & Wallet
  Console for production.
- On the server the wallet's token is the gateway's payment-method token (a Stripe `pm_...`, a
  Braintree nonce, a Square source id), which `create({ paymentMethod })` takes. The platform
  never decrypts a wallet token (payment-t244).

## Commands

- `npm run check`: types, lint, format, unused code (knip) and tests; it must pass before a commit.
- `npm run fix`: formats and fixes what lint can.
- `leyyo commit "<message>"`, `leyyo publish`: the global leyyo CLI (`npm i -g @leyyo/cli-runner`).
- `leyyo generate <kind> <Name>` (`leyyo g`): new files of the leyyo kinds; `leyyo generate help`.
