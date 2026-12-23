import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** An operation of a payout connection, as metrics and errors name it. */
export type PayoutOperation = 'create' | 'get' | 'verify';

/**
 * How an operation ended: `ok`, or the error class it failed with (`invalid`, `rejected`,
 * `conflict`, `not-found`, `signature`, `quota`, `timeout`, `outcome-unknown`, `unavailable`,
 * `authentication`, `error` for any other).
 */
export type PayoutOutcome =
  | 'ok'
  | 'invalid'
  | 'rejected'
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
 * The Prometheus metrics of the payout connections, created through `metricFactory` of
 * `@leyyo/core` at their first use: `payout_operations_total` (the operations, by connection,
 * operation and outcome) and `payout_operation_duration_seconds` (how long they took). Nothing is
 * measured until the application plugs a metrics package into the core. Never labelled by an
 * amount, a currency, an id, a reference or a recipient.
 */
export interface PayoutMetrics {
  /** Counts an operation by how it ended and records how long it took. */
  measured(connection: string, op: PayoutOperation, outcome: PayoutOutcome, seconds: number): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

/** The metrics, once created. */
interface PayoutMetricSet {
  readonly operations: MetricCounter;
  readonly duration: MetricHistogram;
}

class PayoutMetricsImpl implements PayoutMetrics {
  private _metrics: PayoutMetricSet | undefined;

  measured(connection: string, op: PayoutOperation, outcome: PayoutOutcome, seconds: number): void {
    const metrics = this._create();
    metrics.operations.inc({ connection, op, outcome });
    metrics.duration.observe({ connection, op, outcome }, seconds);
  }

  $testReset(): void {
    this._metrics = undefined;
  }

  /** Creates the metrics in `metricFactory` once. */
  private _create(): PayoutMetricSet {
    this._metrics ??= {
      operations: metricFactory.createCounter({
        name: 'payout_operations_total',
        help: 'Operations of a payout connection, by operation and how they ended',
        labelNames: ['connection', 'op', 'outcome'],
      }),
      duration: metricFactory.createHistogram({
        name: 'payout_operation_duration_seconds',
        help: 'How long an operation of a payout connection took',
        labelNames: ['connection', 'op', 'outcome'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of the payout connections of the process. */
export const payoutMetrics: PayoutMetrics = new PayoutMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.payout.metrics', () => {
  payoutMetrics.$testReset();
});
