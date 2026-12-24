import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** An operation of a billing connection, as metrics and errors name it. */
export type BillingOperation =
  | 'subscribe'
  | 'checkout'
  | 'get'
  | 'list'
  | 'change'
  | 'cancel'
  | 'pause'
  | 'resume'
  | 'invoices'
  | 'portal'
  | 'record-usage'
  | 'verify';

/**
 * How an operation ended: `ok`, or the error class it failed with (`invalid`, `rejected`,
 * `declined`, `unsupported`, `conflict`, `not-found`, `signature`, `quota`, `timeout`, `outcome-unknown`, `unavailable`,
 * `authentication`, `error` for any other).
 */
export type BillingOutcome =
  | 'ok'
  | 'invalid'
  | 'rejected'
  | 'declined'
  | 'unsupported'
  | 'conflict'
  | 'not-found'
  | 'signature'
  | 'quota'
  | 'timeout'
  | 'outcome-unknown'
  | 'unavailable'
  | 'authentication'
  | 'error';

/**
 * The Prometheus metrics of the billing connections, created through `metricFactory` of
 * `@leyyo/core` at their first use: `billing_operations_total` (the operations, by connection,
 * operation and outcome) and `billing_operation_duration_seconds` (how long they took). Nothing is
 * measured until the application plugs a metrics package into the core. Never labelled by an
 * amount, a currency, an id, a price or a reference.
 */
export interface BillingMetrics {
  /** Counts an operation by how it ended and records how long it took. */
  measured(
    connection: string,
    op: BillingOperation,
    outcome: BillingOutcome,
    seconds: number,
  ): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

/** The metrics, once created. */
interface BillingMetricSet {
  readonly operations: MetricCounter;
  readonly duration: MetricHistogram;
}

class BillingMetricsImpl implements BillingMetrics {
  private _metrics: BillingMetricSet | undefined;

  measured(
    connection: string,
    op: BillingOperation,
    outcome: BillingOutcome,
    seconds: number,
  ): void {
    const metrics = this._create();
    metrics.operations.inc({ connection, op, outcome });
    metrics.duration.observe({ connection, op, outcome }, seconds);
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  /** Creates the metrics in `metricFactory` once. */
  private _create(): BillingMetricSet {
    this._metrics ??= {
      operations: metricFactory.createCounter({
        name: 'billing_operations_total',
        help: 'Operations of a billing connection, by operation and how they ended',
        labelNames: ['connection', 'op', 'outcome'],
      }),
      duration: metricFactory.createHistogram({
        name: 'billing_operation_duration_seconds',
        help: 'How long an operation of a billing connection took',
        labelNames: ['connection', 'op', 'outcome'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of the billing connections of the process. */
export const billingMetrics: BillingMetrics = new BillingMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.billing.metrics', () => {
  billingMetrics.$testReset();
});
