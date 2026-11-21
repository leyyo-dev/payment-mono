import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('[1.1] package', () => {
  test('[1.1.1] loads', async () => {
    const payment = await import('@leyyo/payment');
    assert.equal(typeof payment.PaymentBase, 'function');
  });

  test('[1.1.2] loads its testing entry', async () => {
    const testing = await import('@leyyo/payment/testing');
    assert.equal(typeof testing.PaymentMemory.create, 'function');
    assert.equal(typeof testing.paymentSuite, 'function');
  });
});
