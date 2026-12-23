import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_PADDLE_CONFIG, PaymentPaddle } from '@leyyo/payment-paddle';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Paddle's sandbox when PAYMENT_PADDLE_API_KEY is set; skipped otherwise. Only a
// sandbox key (pdl_sdbx_...) runs it. The sandbox account needs a default payment link (or
// PAYMENT_PADDLE_CHECKOUT_URL). It opens a checkout, reads the transaction and cancels it: no
// money moves. It prints nothing: no key, no id.
const env = testTool.envOf('PAYMENT_PADDLE');
const isSet = env['apiKey'] !== undefined;
const isSandbox = env['apiKey']?.startsWith('pdl_sdbx_') === true;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-paddle',
    target: 'Paddle Billing API (sandbox)',
    kind: 'account',
  });
  test('[payment-t183] opens a checkout, reads it and cancels it', async () => {
    assert.ok(
      isSandbox,
      'PAYMENT_PADDLE_API_KEY is not a sandbox key; the live test runs only in the sandbox',
    );
    attachFetch();
    const payment = PaymentPaddle.configure(PAYMENT_PADDLE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'EUR' },
        reference: `leyyo-${String(Date.now())}`,
        description: 'leyyo payment-paddle live test',
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://'));
      const read = await payment.get(checkout.id);
      assert.equal(read.status, 'requires-action');
      const canceled = await payment.cancel({ paymentId: checkout.id });
      assert.equal(canceled.status, 'canceled');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
