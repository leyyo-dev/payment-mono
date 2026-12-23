import { connections } from '@leyyo/core';
import {
  InjectPayout,
  PayoutHost,
  PayoutUnavailableError,
  payoutMetrics,
  payouts,
  type PayoutBase,
} from '@leyyo/payment-payout';
import { PayoutMemory } from '@leyyo/payment-payout/testing';
import { dataSourceContractSuite } from '@leyyo/test/vitest';

/** A payout every memory connection takes. */
const PAYOUT = {
  amount: { value: 1050, currency: 'EUR' },
  recipient: { kind: 'email', value: 'vendor@velo.example' },
  reference: 'W-1001',
} as const;

// The contract of a data source area (the leyyo `dsr` rule), through the memory connection.
dataSourceContractSuite<PayoutBase>(3, {
  area: 'payout',
  tech: 'memory',
  pool: payouts,
  setup: (name) => PayoutMemory.create(name).configure({}),
  bare: (name) => PayoutMemory.create(name),
  host: () => new PayoutHost(),
  operate: (connection) => connection.create(PAYOUT),
  unavailable: PayoutUnavailableError,
  failOpen: (connection, isFailing) => {
    if (connection instanceof PayoutMemory) {
      connection.failOpen(
        isFailing
          ? new PayoutUnavailableError({ connection: connection.name, op: 'connect' })
          : undefined,
      );
    }
  },
  drop: (connection, isDropped) => {
    if (connection instanceof PayoutMemory) {
      connection.$testDrop(
        isDropped
          ? new PayoutUnavailableError({ connection: connection.name, op: 'ping' })
          : undefined,
      );
    }
  },
  inject: (name) => InjectPayout(name),
  // Health checks and metrics through the core contracts, read from testTool.infra().
  infra: true,
  // The memory connection opens at bootstrap by default; `lazy` tests the open on the first
  // operation (dsr.3.8). The memory connection cannot hold its open, so it has no `hold`.
  lazy: {
    setup: (name) => PayoutMemory.create(name).configure({ eager: false }),
    native: (connection) => connection.native,
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    payoutMetrics.$testReset();
  },
});
