import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHooks, type SourceOpened } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';

// The hooks of the area and of one connection are in the contract suite (contract.test.ts, [9.7]
// and [9.8]); this is what a payment connection reports.

afterEach(() => {
  payments.$testReset();
  sourceHooks.$testReset();
});

describe('[10.1] hooks (docs/hooks.md)', () => {
  test('[10.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const transport = testTool.transport();
    payments.hook({ opened: (e) => void opened.push(e) });
    payments.hook(transport);
    const payment = PaymentMemory.create('eu').configure({ callTimeoutMs: 500 }).attach();
    await payment.connect();
    await payment.close();
    await testTool.settle();
    assert.equal(opened.length, 1);
    testMatch.like(opened[0], {
      area: 'payment',
      tech: 'memory',
      name: 'eu',
      driver: 'PaymentMemory',
      given: 'options',
      fields: { callTimeoutMs: 500 },
      hasNative: false,
    });
    testMatch.same(
      transport.sent.map((s) => s.channel),
      ['payment.opened', 'payment.closed'],
    );
  });
});
