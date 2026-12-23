import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_ADYEN_CONFIG, PaymentAdyen } from '@leyyo/payment-adyen';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Adyen's test environment when PAYMENT_ADYEN_API_KEY and
// PAYMENT_ADYEN_MERCHANT_ACCOUNT are set; skipped otherwise. With PAYMENT_ADYEN_LIVE_PREFIX or
// PAYMENT_ADYEN_BASE_URL set it refuses to run, so it never moves real money. It prints nothing.
const env = testTool.envOf('PAYMENT_ADYEN');
const isSet = env['apiKey'] !== undefined && env['merchantAccount'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-adyen',
    target: 'Adyen Checkout API v72 (test environment)',
    kind: 'account',
  });
  test('[payment-t57] pays with a test card of Adyen, captures and refunds a part, opens a session', async () => {
    assert.ok(
      env['livePrefix'] === undefined && env['baseUrl'] === undefined,
      'PAYMENT_ADYEN_LIVE_PREFIX is set; the live test runs only in the test environment',
    );
    attachFetch();
    const payment = PaymentAdyen.configure(PAYMENT_ADYEN_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const amount = { value: 1050, currency: 'EUR' };
      const reference = `leyyo-live-${String(Date.now())}`;
      const returnUrl = 'https://velo.example/return';
      // Adyen's unencrypted test values (test_...), which only its test environment takes.
      const card = JSON.stringify({
        type: 'scheme',
        encryptedCardNumber: 'test_4111111111111111',
        encryptedExpiryMonth: 'test_03',
        encryptedExpiryYear: 'test_2030',
        encryptedSecurityCode: 'test_737',
      });
      const made = await payment.create({
        amount,
        reference,
        returnUrl,
        paymentMethod: card,
        capture: 'manual',
      });
      assert.equal(made.status, 'authorized');
      const captured = await payment.capture({ paymentId: made.id, amount });
      assert.equal(captured.status, 'pending');
      const refund = await payment.refund({
        paymentId: made.id,
        amount: { value: 100, currency: 'EUR' },
      });
      assert.notEqual(refund.id, '');
      const checkout = await payment.checkout({ amount, reference, returnUrl });
      assert.ok(checkout.url.startsWith('https://'));
    } finally {
      await payment.close();
    }
  }, 60_000);
});
