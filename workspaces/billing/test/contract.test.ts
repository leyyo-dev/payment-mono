import { connections } from '@leyyo/core';
import {
  InjectBilling,
  BillingHost,
  BillingUnavailableError,
  billingMetrics,
  billings,
  type BillingBase,
} from '@leyyo/billing';
import { BillingMemory } from '@leyyo/billing/testing';
import { dataSourceContractSuite } from '@leyyo/test/vitest';

/** A subscription every memory connection takes. */
const SUBSCRIPTION = {
  customerId: 'cus_1',
  items: [{ priceId: 'price_1' }],
  reference: 'S-1001',
} as const;

// The contract of a data source area (the leyyo `dsr` rule), through the memory connection.
dataSourceContractSuite<BillingBase>(3, {
  area: 'billing',
  tech: 'memory',
  pool: billings,
  setup: (name) => BillingMemory.create(name).configure({}),
  bare: (name) => BillingMemory.create(name),
  host: () => new BillingHost(),
  operate: (connection) => connection.subscribe(SUBSCRIPTION),
  unavailable: BillingUnavailableError,
  failOpen: (connection, isFailing) => {
    if (connection instanceof BillingMemory) {
      connection.failOpen(
        isFailing
          ? new BillingUnavailableError({ connection: connection.name, op: 'connect' })
          : undefined,
      );
    }
  },
  drop: (connection, isDropped) => {
    if (connection instanceof BillingMemory) {
      connection.$testDrop(
        isDropped
          ? new BillingUnavailableError({ connection: connection.name, op: 'ping' })
          : undefined,
      );
    }
  },
  inject: (name) => InjectBilling(name),
  // Health checks and metrics through the core contracts, read from testTool.infra().
  infra: true,
  // The memory connection opens at bootstrap by default; `lazy` tests the open on the first
  // operation (dsr.3.8). The memory connection cannot hold its open, so it has no `hold`.
  lazy: {
    setup: (name) => BillingMemory.create(name).configure({ eager: false }),
    native: (connection) => connection.native,
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    billingMetrics.$testReset();
  },
});
