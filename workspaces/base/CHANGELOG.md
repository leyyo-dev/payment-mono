# Changelog

## 0.1.48 (2026-12-28)

leyyo build and leyyo extract in place of the build chain and leyyo gen (cli-1087)

## 0.1.47 (2026-12-28)

the leyyo files stand in src/leyyo/ and names are FQN.of (fil.2); the system files are the ones every repository shares (tol.3.1); every lint rule of leyyo is on

## 0.1.46 (2026-12-25)

payment: a repeated request is known by its key; unknown outcomes are looked up

## 0.1.43 (2026-12-24)

stripe: several sellers in one payment, held until releaseSplit, taken back by holdSplit and by refunds (payment-14)

## 0.1.42 (2026-12-24)

splits: holdSplit takes a released share back on iyzico and Craftgate (payment-14)

## 0.1.41 (2026-12-24)

marketplaces: a payment, a capture and a refund split among sellers, releaseSplit (payment-t494 to payment-t505)

## 0.1.40 (2026-12-23)

a source attached after the start is opened, health-checked and closed (record-39)

## 0.1.39 (2026-12-19)

payment: disputes, saved customers and methods, payments and refunds without an amount, Adyen cancel and reversal; driver fixes of 2026-12-18 (payment-9, payment-15, payment-16)

## 0.1.38 (2026-12-18)

Move the pool onto core's dataSourcePools (common-1980)

## 0.1.37 (2026-12-17)

Signed query of a notification (payment-8)

## 0.1.36 (2026-12-17)

Lazy part of the data-source contract suite (test-153)

## 0.1.35 (2026-12-16)

Errors about a connection carry connection, driver and op (dsr.10.4)

## 0.1.34 (2026-12-16)

Host starts its connections with connections.startAll (llm-12)

## 0.1.33 (2026-12-14)

Name the external standards the code follows with @see tags (common-155)

## 0.1.32 (2026-12-11)

payment: route-only payment webhook
