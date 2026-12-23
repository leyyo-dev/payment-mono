import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import {
  PAYMENT_PAYPAL_CONFIG,
  PAYMENT_PAYPAL_SANDBOX_URL,
  PaymentPaypal,
} from '@leyyo/payment-paypal';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against PayPal's sandbox when PAYMENT_PAYPAL_CLIENT_ID and PAYMENT_PAYPAL_CLIENT_SECRET
// are set; skipped otherwise. PAYMENT_PAYPAL_BASE_URL must be the sandbox's address
// (https://api-m.sandbox.paypal.com): the live API never runs here. It prints nothing.
const env = testTool.envOf('PAYMENT_PAYPAL');
const isSet = env['clientId'] !== undefined && env['clientSecret'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-paypal',
    target: 'PayPal Orders API v2 (sandbox)',
    kind: 'account',
  });
  test('[payment-t194] creates an order in the sandbox and reads it', async () => {
    assert.equal(
      env['baseUrl'],
      PAYMENT_PAYPAL_SANDBOX_URL,
      'PAYMENT_PAYPAL_BASE_URL is not the sandbox; the live test runs only in the sandbox',
    );
    attachFetch();
    const payment = PaymentPaypal.configure(PAYMENT_PAYPAL_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'EUR' },
        reference: `leyyo-live-${String(Date.now())}`,
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://www.sandbox.paypal.com/'));
      const read = await payment.get(checkout.paymentId ?? checkout.id);
      assert.equal(read.status, 'requires-action');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
