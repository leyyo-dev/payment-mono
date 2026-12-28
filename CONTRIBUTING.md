# Contributing

A Leyyo monorepo (the leyyo `mon` rules). Its packages live in `workspaces/<folder>` and share one
version; the root `workspaces` field lists them in build order. The developer tools (bump, commit,
publish, banner, generate) come from the global leyyo CLI (`npm i -g @leyyo/cli-runner`); nothing
a CI runs needs it.

## Dependencies

- `@leyyo/core` comes from the registry; it is a peer dependency of every package, and a dev
  dependency for its own tests.
- Inside this repository packages resolve to their source through the `@leyyo/payment-mono`
  condition (tsconfig `customConditions`, Vitest `resolve.conditions`), in builds to `dist/`.
  Every Leyyo monorepo has its own condition, so packages of another one resolve to their `dist/`.

## Code

English, JSDoc on every export, `.ts` extensions in relative imports, `import type`, full
strictness, no `any`, standard TC39 decorators, `@leyyo/core` imported first. FQNs come from each
package's `src/leyyo/namespace.ts` (`FQN.of('X')`, prefix `leyyo.payment`), made with `leyyo g fqn leyyo.payment -w base`;
the packages so far write their FQNs as text (`leyyo.payment.PaymentInvalidError`).

- Payment providers are data sources (the leyyo `dsr` rule, `prv.6.1`): a driver `Payment{Driver}`
  extends `PaymentBase`, its setup `PaymentSetup` (`.configure(...)`, `.native(...)`,
  `.optional()`, `.hook(...)`, `.attach()`); its config `Payment{Driver}Config`
  (`PAYMENT_{DRIVER}_*`) is on demand, its credentials and addresses sealed, its secrets
  `@Secret()`, its booleans `'boolean | undefined'`, and it has `eager` (`PAYMENT_{DRIVER}_EAGER`).
  A driver reads its options when it opens (on its first operation, or at start when it is eager),
  never in its constructor.
- The base checks and normalizes every request (`WireCreate`, `WireCheckout`, `WireCapture`,
  `WireCancel`, `WireRefund`, `WireNotification`) before a driver sees it; a driver never checks a
  request again. It lists its `features` and implements the protected method of each
  (`createPayment`, `createCheckout`, `readPayment`, `capturePayment`, `cancelPayment`,
  `refundPayment`, `verifyNotification`), plus `open`, `disconnect`, `errorClassOf` and, when the
  provider has a free call, `pingServer`; it passes the `signal` of `callTimeoutMs` on.
- Never a card number (`docs/design.md` decision 4): a driver takes provider tokens, payment-method
  ids or hosted pages only, and refuses what looks like raw card data (`payment-method`).
- Amounts reach a driver in ISO 4217 minor units with their decimal text; it rescales to its
  provider's digits with `paymentCurrencyTool.rescale` and refuses what does not fit, never with
  floating point arithmetic.
- Every call that changes something sends the wire's `idempotencyKey` the way the provider takes
  it; a provider without one says so in its README.
- `verify` checks the signature with `paymentWebhookTool` (an HMAC compared in constant time, the
  timestamp within `webhookToleranceMs`), or asks the provider; `this.unverified(reason)` refuses a
  notification, never with the signature or the secret in the error.
- HTTP providers are called through `HttpClient` of `@leyyo/http` (no correlation id, no baggage,
  `retry: false` on every call), never through the provider's SDK. A provider that signs every
  request in `Authorization`, which `HttpClient` writes only as `Bearer` or `Basic`, is not built
  until `HttpClient` has a request signer (`docs/design.md` decision 11).
- A driver maps the provider's own codes first, then the status (`classOfStatus`). What its
  provider cannot take it refuses with `this.refuse(op, field)` before the call; what only helps
  the caller's bookkeeping and the provider cannot keep (a customer, a locale) it drops, and its
  README says so. It never sends a request again on its own.
- Never a real card number, phone number or e-mail address in code, tests or docs: the
  providers' published test tokens and cards, `.example` domains only.
- Error classes: one per kind (`err`), each in its own file, with its `en` text in
  `src/assets/i18n/en.json`; the literals (`PaymentStatus`, `PaymentRefundStatus`,
  `PaymentFeature`, `PaymentCaptureMode`, `PaymentActionKind`) are registered in `src/literals.ts`
  with their texts; a test checks them.
- Every package registers itself with `packageGuard` in `src/leyyo/guard.ts`, the first import of its
  `index.ts`.

## Tests

- Vitest; tests live in each package's `test/` folder as `*.test.ts`, named by their id
  (`[payment-t12] ...`, numbers from `commands/next-id.cjs` of leyyo/common-mono).
- `describe`/`test` are imported from `vitest` (never `it`); assertions use `node:assert`
  (`import { strict as assert } from 'node:assert'`), and `testMatch` of `@leyyo/core/testing`
  where it has no form. Never Vitest's `expect`.
- Test runs are quiet: test workers write nothing to stdout (`vitest.setup.ts`).
- The base ships `PaymentMemory` (`prv.6.8`, `prv.6.11`) under its `/testing` export; `paymentSuite` is in
  `@leyyo/payment-testing`, a dev dependency next to Vitest; the contract of the area runs through `PaymentMemory` (`dataSourceContractSuite` of
  `@leyyo/test`). `PaymentMemory` sets `static defaultEager = true` (`false` on `PaymentBase`), so
  it opens at start when neither `eager` nor `PAYMENT_EAGER` says otherwise; a driver that opens
  something real keeps `false`. Every driver runs `paymentSuite` against a fake of its provider on a local HTTP
  server (`vitestKit.useHttpServer` of `@leyyo/test`, `test/fake-api.ts`), giving the fields it
  refuses in `refuses`, a signed `notification` (with the provider's documented example signature
  in its own tests where one is published) and, where they apply, `tampered`, `reference` and
  `explicitAmounts`. No test reaches the network.
- The live test of a driver is `test/live.test.ts`, run against the provider's sandbox or test mode
  when its keys (`PAYMENT_{DRIVER}_*`, `dsr.7.1`) are set, skipped otherwise; it refuses to run
  with a key or an address that is not a test one where that can be told, never moves real money
  and prints no value.
- A live suite names what it runs against with `vitestKit.useRealRun(...)` of `@leyyo/test`. A
  full run with the driver's keys and `LEYYO_REAL_RUNS=1` (`LEYYO_REAL_RUNS=1 npm test`) records
  it in `docs/real-runs.json`; never record with a filter (`-t`, one file), and never write a
  line by hand.
  The target says the mode the suite runs in, after the API's name: `(sandbox)`, `(test mode)`,
  `(test environment)`; a suite that can only run on a live account says so.

## Before committing

`npm run check` must pass. Packages version on their own: every commit raises the version of
each package it changes and leaves the others as they are. Stage the files (`git add`), then
`leyyo commit "<message>"` raises the build number of the changed packages when needed
(`leyyo bump minor -w <workspace>` and the like for a bigger step). The pre-commit hook
(`leyyo guard`) refuses a commit that leaves a changed package at its version in `HEAD` or moves
the version of a package that did not change.
