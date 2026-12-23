import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_STRIPE_CONFIG, PaymentStripe } from '@leyyo/payment-stripe';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Stripe's test mode when PAYMENT_STRIPE_SECRET_KEY is set; skipped otherwise. Only a
// test key (sk_test_..., rk_test_...) runs it: a live key never moves real money here. It prints
// nothing: no key, no id.
const env = testTool.envOf('PAYMENT_STRIPE');
const key = env['secretKey'];
const isSet = key !== undefined;
const isTestKey = key !== undefined && /^(sk|rk)_test_/.test(key);

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-stripe',
    target: 'Stripe API v1 (test mode)',
    kind: 'account',
  });
  test('[payment-t243] creates, captures in part and refunds a test payment, and opens a checkout', async () => {
    assert.ok(
      isTestKey,
      'PAYMENT_STRIPE_SECRET_KEY is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const payment = PaymentStripe.configure(PAYMENT_STRIPE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const amount = { value: 1050, currency: 'EUR' };
      const reference = `leyyo-live-${String(Date.now())}`;
      // pm_card_visa: Stripe's test PaymentMethod of a Visa card.
      const made = await payment.create({
        amount,
        reference,
        paymentMethod: 'pm_card_visa',
        capture: 'manual',
      });
      assert.equal(made.status, 'authorized');
      const captured = await payment.capture({
        paymentId: made.id,
        amount: { value: 1000, currency: 'EUR' },
      });
      assert.equal(captured.status, 'succeeded');
      const refund = await payment.refund({
        paymentId: made.id,
        amount: { value: 100, currency: 'EUR' },
      });
      assert.notEqual(refund.id, '');
      const read = await payment.get(made.id);
      assert.equal(read.status, 'partially-refunded');
      const checkout = await payment.checkout({
        amount,
        reference,
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://'));
    } finally {
      await payment.close();
    }
  }, 60_000);
});
