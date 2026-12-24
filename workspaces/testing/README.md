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

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 payment
🟩 testing
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/payment-testing

The shared tests of the payment packages, on Vitest: every package built on `@leyyo/payment` runs
them from its own test file against its own connection, so all of them keep the same behaviour.

```bash
npm install --save-dev vitest @leyyo/payment-testing
```

```ts
import { paymentSuite } from '@leyyo/payment-testing';

paymentSuite(3, async () => ({ payment /* , ... */ }));
```

It is a test package: a dev dependency of tests only, never a dependency of production code, so
an application installed with `npm ci --omit=dev` carries neither it nor Vitest. The fakes that
need no Vitest (memory drivers and helpers) stay in `@leyyo/payment/testing`.

## Exports

- `paymentSuite`: the behaviour every payment driver must have: every operation of its `features`, refusals before the driver, error mapping (`failNext`), notifications verified and tampered ones refused, a dispute read and answered and its notification (`disputeId`, `disputeActions`, `disputeNotification` of the target), a customer and a saved payment method kept, paid with and forgotten (`methodToken`, `methodOwner`, `methodOwnerOnSave`, `savedPaymentMethod`), a payment shared among sellers and a held share released (`sellers`, `heldSplit`), an operation after `close`.
- `paymentTransportCheck`: inside a test, checks that a driver reports its address to the transport policy of `@leyyo/core` (common-1660): plain `http://` off loopback refused at attach in `production`, accepted with `insecure: { reason }` and listed, loopback and `https://` untouched.

Types:

- `PaymentTransportCase`: a driver under the transport check, with how to attach one of its connections.
- `PaymentSuiteFactory`: opens a connection for the suite.
- `PaymentSuiteTarget`: a connected payment connection, with what the suite may do with it. `refuses` lists the fields the driver refuses on every operation, `createRefuses` those only `create` refuses while `checkout` takes them (Square's metadata, kept on the order of a payment link).
- `PaymentSuiteFailure`: a failure the suite asks a driver to fake, by the error class it must come out as.
- `PaymentSuiteRefusal`: a field of the suite's full request that a driver refuses because its provider cannot take it.
