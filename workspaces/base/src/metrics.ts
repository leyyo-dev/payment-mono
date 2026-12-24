import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/** An operation of a payment connection, as metrics and errors name it. */
export type PaymentOperation =
  | 'create'
  | 'checkout'
  | 'get'
  | 'capture'
  | 'cancel'
  | 'refund'
  | 'verify'
  | 'get-dispute'
  | 'answer-dispute'
  | 'save-customer'
  | 'delete-customer'
  | 'save-method'
  | 'list-methods'
  | 'delete-method'
  | 'release-split'
  | 'hold-split';

/**
 * How an operation ended: `ok`, or the error class it failed with (`invalid`, `unsupported`,
 * `currency-mismatch`, `declined`, `rejected`, `conflict`, `not-found`, `signature`, `quota`,
 * `timeout`, `outcome-unknown`, `unavailable`, `authentication`, `error` for any other).
 */
export type PaymentOutcome =
  | 'ok'
  | 'invalid'
  | 'unsupported'
  | 'currency-mismatch'
  | 'declined'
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
 * The Prometheus metrics of the payment connections, created through `metricFactory` of
 * `@leyyo/core` at their first use: `payment_operations_total` (the operations, by connection,
 * operation and outcome) and `payment_operation_duration_seconds` (how long they took). Nothing is
 * measured until the application plugs a metrics package into the core. Never labelled by an
 * amount, a currency, an id, a reference or a customer.
 */
export interface PaymentMetrics {
  /** Counts an operation by how it ended and records how long it took. */
  measured(
    connection: string,
    op: PaymentOperation,
    outcome: PaymentOutcome,
    seconds: number,
  ): void;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

/** The metrics, once created. */
interface PaymentMetricSet {
  readonly operations: MetricCounter;
  readonly duration: MetricHistogram;
}

class PaymentMetricsImpl implements PaymentMetrics {
  private _metrics: PaymentMetricSet | undefined;

  measured(
    connection: string,
    op: PaymentOperation,
    outcome: PaymentOutcome,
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
  private _create(): PaymentMetricSet {
    this._metrics ??= {
      operations: metricFactory.createCounter({
        name: 'payment_operations_total',
        help: 'Operations of a payment connection, by operation and how they ended',
        labelNames: ['connection', 'op', 'outcome'],
      }),
      duration: metricFactory.createHistogram({
        name: 'payment_operation_duration_seconds',
        help: 'How long an operation of a payment connection took',
        labelNames: ['connection', 'op', 'outcome'],
      }),
    };
    return this._metrics;
  }
}

/** The metrics of the payment connections of the process. */
export const paymentMetrics: PaymentMetrics = new PaymentMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.payment.metrics', () => {
  paymentMetrics.$testReset();
});
