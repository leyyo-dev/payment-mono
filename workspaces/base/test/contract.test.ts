import { connections } from '@leyyo/core';
import {
  PaymentHost,
  PaymentUnavailableError,
  paymentMetrics,
  payments,
  InjectPayment,
  type PaymentBase,
} from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';
import { dataSourceContractSuite } from '@leyyo/test/vitest';

/** A checkout every memory connection takes. */
const CHECKOUT = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
};

// The contract of a data source area (the leyyo `dsr` rule), through the memory connection.
dataSourceContractSuite<PaymentBase>(9, {
  area: 'payment',
  tech: 'memory',
  pool: payments,
  setup: (name) => PaymentMemory.create(name).configure({}),
  bare: (name) => PaymentMemory.create(name),
  host: () => new PaymentHost(),
  operate: (connection) => connection.checkout(CHECKOUT),
  unavailable: PaymentUnavailableError,
  failOpen: (connection, isFailing) => {
    if (connection instanceof PaymentMemory) {
      connection.failOpen(
        isFailing
          ? new PaymentUnavailableError({ connection: connection.name, op: 'connect' })
          : undefined,
      );
    }
  },
  drop: (connection, isDropped) => {
    if (connection instanceof PaymentMemory) {
      connection.$testDrop(
        isDropped
          ? new PaymentUnavailableError({ connection: connection.name, op: 'ping' })
          : undefined,
      );
    }
  },
  inject: (name) => InjectPayment(name),
  // Health checks and metrics through the core contracts, read from testTool.infra().
  infra: true,
  // The memory connection opens at bootstrap by default; the contract keeps that. `lazy` tests the
  // open on the first operation (dsr.3.8), payment-t308 and the tests after it what is the area's
  // own. The memory connection cannot hold its open, so it has no `hold`.
  lazy: {
    setup: (name) => PaymentMemory.create(name).configure({ eager: false }),
    native: (connection) => connection.native,
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    paymentMetrics.$testReset();
  },
});
