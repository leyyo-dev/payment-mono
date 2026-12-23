import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_PAYTR_CONFIG, PaymentPaytr } from '@leyyo/payment-paytr';
import { attachFetch } from './fake-api.ts';
import { CUSTOMER } from './paytr-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Asks PayTR for an iFrame token of a test payment when the store's keys are set and
// PAYMENT_PAYTR_TEST_MODE=true; skipped otherwise. Without test mode it refuses to run, so it
// never takes real money. It prints nothing: no key, no token.
const env = testTool.envOf('PAYMENT_PAYTR');
const isSet =
  env['merchantId'] !== undefined &&
  env['merchantKey'] !== undefined &&
  env['merchantSalt'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-paytr',
    target: 'PayTR iFrame API (test mode)',
    kind: 'account',
  });
  test('[payment-t207] opens an iFrame of a test payment', async () => {
    assert.equal(
      env['testMode'],
      'true',
      'PAYMENT_PAYTR_TEST_MODE is not true; the live test runs only in test mode',
    );
    attachFetch();
    const payment = PaymentPaytr.configure(PAYMENT_PAYTR_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'TRY' },
        reference: `leyyo${String(Date.now())}`,
        returnUrl: 'https://velo.example/payments/return',
        customer: CUSTOMER,
      });
      assert.ok(checkout.url.startsWith('https://www.paytr.com/odeme/guvenli/'));
    } finally {
      await payment.close();
    }
  }, 60_000);
});
