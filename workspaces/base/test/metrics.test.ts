import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, testResets } from '@leyyo/core';
import { testTool, type RecordingInfra } from '@leyyo/core/testing';
import { PaymentQuotaError, paymentMetrics, payments } from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';

afterEach(async () => {
  paymentMetrics.$testReset();
  payments.$testReset();
  config.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

/**
 * The measurements of the recorder as lines of the Prometheus text format, `name{labels} value`;
 * a histogram counts its observations as `name_count`.
 */
function render(infra: RecordingInfra): string {
  const values = new Map<string, number>();
  for (const metric of infra.metrics.values()) {
    const name = metric.kind === 'histogram' ? `${metric.spec.name}_count` : metric.spec.name;
    for (const call of metric.calls) {
      const text = Object.entries(call.labels)
        .map(([k, v]) => `${k}="${v}"`)
        .join(',');
      const key = `${name}{${text}}`;
      values.set(key, (values.get(key) ?? 0) + (call.op === 'observe' ? 1 : call.value));
    }
  }
  return [...values].map(([key, value]) => `${key} ${String(value)}`).join('\n');
}

describe('[11.1] metrics', () => {
  test('[11.1.1] operations are counted by operation and outcome, labelled by connection only', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const payment = PaymentMemory.create().configure({}).attach();
    await payment.connect();
    const request = {
      amount: { value: 4242, currency: 'EUR' },
      reference: 'secret-reference',
      paymentMethod: 'secret-token',
      customer: { email: 'secret@velo.example' },
    };
    const made = await payment.create(request);
    await payment.refund({ paymentId: made.id, amount: { value: 100, currency: 'EUR' } });
    await assert.rejects(payment.create({ ...request, amount: { value: 0, currency: 'EUR' } }));
    payment.failNext(new PaymentQuotaError({ connection: 'main', op: 'get' }));
    await assert.rejects(payment.get(made.id));
    payment.failNext(new Error('boom'));
    await assert.rejects(payment.get(made.id));
    await assert.rejects(payment.get('memory-404'));
    const text = render(infra);
    for (const [op, outcome, count] of [
      ['create', 'ok', 1],
      ['refund', 'ok', 1],
      ['create', 'invalid', 1],
      ['get', 'quota', 1],
      ['get', 'error', 1],
      ['get', 'not-found', 1],
    ] as const) {
      const line = `payment_operations_total{connection="main",op="${op}",outcome="${outcome}"} ${String(count)}`;
      assert.ok(text.includes(line), text);
    }
    assert.ok(
      text.includes(
        'payment_operation_duration_seconds_count{connection="main",op="create",outcome="ok"} 1',
      ),
    );
    // Never an amount, a currency, a reference, a token or a customer (inf.4.3).
    assert.ok(!/secret|4242|EUR/.test(text), text);
    await payment.close();
  });
});
