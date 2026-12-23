import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_MOLLIE_CONFIG, PaymentMollie } from '@leyyo/payment-mollie';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Mollie's test mode when PAYMENT_MOLLIE_API_KEY is set; skipped otherwise. Only a
// test key (test_...) runs it, so it never moves real money; it prints nothing.
const env = testTool.envOf('PAYMENT_MOLLIE');
const key = env['apiKey'];

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(key === undefined)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-mollie',
    target: 'Mollie Payments API v2 (test mode)',
    kind: 'account',
  });
  test('[payment-t172] opens a checkout in test mode and reads it', async () => {
    assert.ok(
      key?.startsWith('test_'),
      'PAYMENT_MOLLIE_API_KEY is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const payment = PaymentMollie.configure(PAYMENT_MOLLIE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'EUR' },
        reference: `leyyo-live-${String(Date.now())}`,
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://'));
      const read = await payment.get(checkout.id);
      assert.equal(read.status, 'requires-action');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
