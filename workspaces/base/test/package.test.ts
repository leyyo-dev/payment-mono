import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';

describe('package', () => {
  test('[payment-t102] loads', async () => {
    const payment = await import('@leyyo/payment');
    assert.equal(typeof payment.PaymentBase, 'function');
  });

  test('[payment-t103] loads its testing entry', async () => {
    const testing = await import('@leyyo/payment/testing');
    assert.equal(typeof testing.PaymentMemory.create, 'function');
    assert.equal('paymentSuite' in testing, false, 'the testing entry loads without Vitest');
    const suite = await import('@leyyo/payment/testing/suite');
    assert.equal(typeof suite.paymentSuite, 'function');
  });
});
