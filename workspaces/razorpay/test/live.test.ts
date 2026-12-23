import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { PaymentNotFoundError, payments } from '@leyyo/payment';
import { PAYMENT_RAZORPAY_CONFIG, PaymentRazorpay } from '@leyyo/payment-razorpay';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Razorpay's test mode when PAYMENT_RAZORPAY_KEY_ID and PAYMENT_RAZORPAY_KEY_SECRET
// are set; skipped otherwise. Only a test key (rzp_test_...) runs it. It opens a Payment Link and
// reads an unknown payment: no money moves. It prints nothing: no key, no id.
const env = testTool.envOf('PAYMENT_RAZORPAY');
const isSet = env['keyId'] !== undefined && env['keySecret'] !== undefined;
const isTestKey = env['keyId']?.startsWith('rzp_test_') === true;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-razorpay',
    target: 'Razorpay API v1 (test mode)',
    kind: 'account',
  });
  test('[payment-t220] opens a Payment Link and reads an unknown payment as not found', async () => {
    assert.ok(
      isTestKey,
      'PAYMENT_RAZORPAY_KEY_ID is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const payment = PaymentRazorpay.configure(PAYMENT_RAZORPAY_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 10000, currency: 'INR' },
        reference: `leyyo-${String(Date.now())}`,
        description: 'leyyo payment-razorpay live test',
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://'));
      await assert.rejects(payment.get('pay_0000000000000x'), PaymentNotFoundError);
    } finally {
      await payment.close();
    }
  }, 60_000);
});
