import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_CHECKOUTCOM_CONFIG, PaymentCheckoutcom } from '@leyyo/payment-checkoutcom';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Checkout.com's sandbox when PAYMENT_CHECKOUTCOM_SECRET_KEY and
// PAYMENT_CHECKOUTCOM_PROCESSING_CHANNEL_ID are set; skipped otherwise. Only a sandbox key
// (sk_sbox_...) runs it: a production key never moves real money here. It prints nothing.
const env = testTool.envOf('PAYMENT_CHECKOUTCOM');
const key = env['secretKey'];
const isSet = key !== undefined && env['processingChannelId'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-checkoutcom',
    target: 'Checkout.com Payments API (sandbox)',
    kind: 'account',
  });
  test('[payment-t130] opens a Hosted Payments Page in the sandbox', async () => {
    assert.ok(key?.startsWith('sk_sbox_'), 'PAYMENT_CHECKOUTCOM_SECRET_KEY is not a sandbox key');
    attachFetch();
    const payment = PaymentCheckoutcom.configure(PAYMENT_CHECKOUTCOM_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'EUR' },
        reference: `leyyo-live-${String(Date.now())}`,
        returnUrl: 'https://velo.example/return',
        customer: { address: { line: '1 Example Street', city: 'London', country: 'GB' } },
      });
      assert.ok(checkout.url.startsWith('https://'));
    } finally {
      await payment.close();
    }
  }, 60_000);
});
