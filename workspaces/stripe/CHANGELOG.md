# Changelog

## 0.1.34 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.33 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.32 (2026-12-25)

payment: a repeated request is known by its key; unknown outcomes are looked up

## 0.1.30 (2026-12-24)

stripe: a type of the shares stays inside its file

## 0.1.29 (2026-12-24)

stripe: several sellers in one payment, held until releaseSplit, taken back by holdSplit and by refunds (payment-14)

## 0.1.28 (2026-12-24)

floors raised

## 0.1.27 (2026-12-24)

billing: subscriptions with Stripe Billing, Paddle Billing and Mollie (@leyyo/billing*); the splits' wire code of Stripe and Paddle shared

## 0.1.26 (2026-12-24)

ranges raised

## 0.1.25 (2026-12-24)

marketplaces: a payment, a capture and a refund split among sellers, releaseSplit (payment-t494 to payment-t505)

## 0.1.24 (2026-12-23)

tests: real-run records in the remaining suites, a describe per server, targets that name the sandbox (site-33)

## 0.1.23 (2026-12-23)

tests: suites against real servers record their run with vitestKit.useRealRun (site-33)

## 0.1.22 (2026-12-19)

payment: floors of the new exports

## 0.1.21 (2026-12-19)

payment: disputes, saved customers and methods, payments and refunds without an amount, Adyen cancel and reversal; driver fixes of 2026-12-18 (payment-9, payment-15, payment-16)

## 0.1.20 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 0.1.19 (2026-12-14)

Add the since records of the config keys
