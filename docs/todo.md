# Todo

## Future providers (2026-11-21)

- [2][np] Add the Turkish banks' virtual POS (Garanti BBVA Sanal POS, İş Bankası Sanal POS, Yapı
  Kredi Posnet) only if a model without card data on the server appears: their 3-D Secure models
  post the card number, the expiry and the CVC from the merchant, which decision 4 rules out (PCI
  DSS beyond SAQ A). Their cards are taken through Craftgate and PayTR meanwhile.
- [4][low] Add an Alipay+ (Antom) driver: its requests carry `client-id`, `request-time` and
  `signature: algorithm=RSA256, keyVersion=…, signature=…` (SHA256withRSA of
  `<METHOD> <URI>\n<client-id>.<request-time>.<body>` with the merchant's private key), headers of
  their own that `HttpClient` can send; answers and notifications are checked with Antom's public
  key. Needs an Antom merchant account. Alipay is also a method of Stripe and Adyen.
- [6][low] Add drivers for the other providers of `workspaces.md` as they are asked for: the global
  ones (Worldpay, Authorize.Net, 2Checkout / Verifone, CyberSource, Airwallex, Payoneer,
  FastSpring, Lemon Squeezy, Skrill, NETELLER), the Turkish ones (Sipay, Param, Moka, Hepsipay),
  North America, Europe (Klarna, Viva Wallet, Nexi, Worldline, Trustly, ...), Asia Pacific (Cashfree,
  Paytm, PhonePe, Xendit, ...), Latin America (PagSeguro, dLocal, EBANX, ...) and the Middle East and
  Africa (PayTabs, Tap, Paymob, Flutterwave, Paystack, ...); each checked against decisions 4 and 11
  first.

## The base (2026-11-21)

- [8][low] Add the URL (or the query) of a notification to `PaymentNotification`, so
  `@leyyo/payment-mercadopago` checks the `data.id` of the query that Mercado Pago signs, not the
  one of the body.
- [9][low] Let a payment of an asynchronous modification have no amount (or a `PaymentModification`
  answer), so `@leyyo/payment-adyen` gets `cancel` (`/cancels`, `/reversals`) and a full refund
  through `/reversals`.
- [10][low] Let a driver give its own default of `webhookToleranceMs` (Paddle's SDKs allow 5
  seconds), and a second string on `create` beside `paymentMethod` (Mercado Pago's
  `payment_method_id`, now `<id>:<token>`).
- [11][low] Add a route helper for leyyo/server-mono that hands a webhook's raw body and headers to
  `verify` and answers the status (and PayTR's plain `OK`).

## Later phases (2026-11-21)

- [12][low] Add subscriptions and billing (the scope of Laravel Cashier): Stripe Billing, Paddle
  Billing, Mollie subscriptions, and the billing services Chargebee, Recurly, Zuora, Maxio,
  Lago, Orb and Polar (plans, trials, coupons, invoices, dunning), as an area of its own.
- [13][low] Add payouts (Stripe payouts, PayPal Payouts, Adyen transfers, Razorpay X).
- [14][low] Add marketplaces and split payments (Stripe Connect, Adyen for Platforms, PayPal
  partner payments, Mangopay, Craftgate and iyzico sub-merchants).
- [15][low] Add disputes and chargebacks: their notification events in `PaymentEvent`, and reading
  and answering a dispute.
- [16][low] Add saved cards and customers (Stripe customers and PaymentMethods, PayPal vault,
  Braintree vault, Craftgate card storage `POST /payment/v1/cards`, Mollie mandates), then `create`
  for PayPal with `vault_id`.

## Drivers (2026-11-21)

- [17][low] `@leyyo/payment-adyen`: allow a manual capture on hosted sessions once Adyen's docs
  confirm it (refused now).
- [18][low] `@leyyo/payment-checkoutcom`: check Checkout.com's digits of every currency against ISO
  4217 (ISO is assumed now), its error codes `payment_not_found` and `idempotency_key_reused`, and
  the refund's `reason` and `metadata`.
- [19][low] `@leyyo/payment-square`: a partial capture through `UpdatePayment` before `complete`,
  and the metadata of the order of a payment link (up to 10 entries).
- [20][low] `@leyyo/payment-paypal`: an offline webhook check (CRC32 of the body and a certificate
  of `PAYPAL-CERT-URL`, SHA256withRSA, with a host allow-list and a chain check), to save the call
  per notification.
- [21][low] `@leyyo/payment-mollie`: send `lines` from the items (Klarna, in3, Billie, Riverty,
  vouchers need them), and drop the classic webhook path once Mollie opens next-gen events of
  payments to every account.
- [22][low] `@leyyo/payment-braintree`: `verify` of `bt_signature` / `bt_payload` (HMAC-SHA1 keyed
  by SHA-1 of the private key, base64 XML that needs a parser), mapping `transaction_settled`,
  `transaction_settlement_declined` and `transaction_disbursed`; and one connection for several
  merchant accounts (a map from the currency to `merchantAccountId`).
- [23][low] `@leyyo/payment-razorpay`: Orders with a `client` action for `checkout.js`, and its S2S
  payment APIs if they open without Razorpay's approval; check three-decimal currencies (KWD, BHD,
  OMR) on a test account.
- [24][low] `@leyyo/payment-mercadopago`: the identification types of each country for
  `nationalId`, and its newer Orders API (`/v1/orders`).
- [25][low] `@leyyo/payment-paddle`: catalog prices and Paddle customers (`ctm_`), and a pinned
  `Paddle-Version`.
- [26][low] `@leyyo/payment-craftgate`: check on a sandbox account what its login-only docs hide
  (the statuses of errors, the unit of `eventTimestamp`, `payloadId` of each event, `returnBackUrl`,
  the unit of `ttl`, the page language, cancel through the refund API, a partial `paidPrice` on
  post-auth), then map `expiresAt` to `ttl` and `locale`; partial refunds of payments with several
  transactions; 3-D Secure on `create` (`3ds-init`, `3ds-complete` and its callback hash).
- [27][low] `@leyyo/payment-paytr`: show pending and failed payments in `get` once PayTR documents
  them (they read as not found now), its bank-transfer iFrame, and check on a test store whether a
  reused `merchant_oid` is refused and the texts of its errors.

## Accounts (2026-11-21)

- [28][acc] Run the live tests on sandbox and test accounts (`PAYMENT_{DRIVER}_*`, each README) and
  check what the fakes could only guess: Adyen's `/sessions` answer and its code of an idempotency
  conflict, Square's status of a decline, PayPal's issue names and the event
  `PAYMENT.CAPTURE.DECLINED`, Mollie's answer of a released authorization, Braintree's decline
  codes (2000 to 3000) and a reused `apiRequestKey`, Razorpay's answers of an unknown id and its
  `refund.*` and `payment_link.*` payloads, Mercado Pago's error body and `expiration_date_to`,
  Paddle's error statuses and digits of each currency, PayTR's `returns` and its `TL`; iyzico's
  signature of an answer with a missing field (signed as empty text now), its HTTP status of each
  error and the result of an unpaid form; Amazon Pay's sandbox; WeChat Pay's error codes and the
  H5 `redirect_url` (API v3 has no sandbox: a merchant id is needed); a Checkout.com key of the
  previous platform (`sk_test_<uuid>`, sent without `Bearer`).

## Drivers (2026-11-22)

- [29][low] `@leyyo/payment-amazonpay`: add `verify` for Amazon Pay's notifications (IPN), which
  come through Amazon SNS: the signature of the SNS message checked with the certificate of its
  `SigningCertURL` (a host allow-list of `sns.<region>.amazonaws.com`, the certificate cached),
  the subscription confirmation answered, then the charge or the refund read with `get`.
- [30][low] `@leyyo/payment-iyzico`: refund a basket of several items (iyzico's refund v1 per item,
  by its `paymentTransactionId`), refused now with `reason: several-items`.
