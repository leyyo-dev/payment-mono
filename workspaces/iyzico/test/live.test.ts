import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import {
  PAYMENT_IYZICO_CONFIG,
  PAYMENT_IYZICO_SANDBOX_BASE_URL,
  PaymentIyzico,
} from '@leyyo/payment-iyzico';
import { attachFetch } from './fake-api.ts';
import { CUSTOMER } from './iyzico-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Opens a checkout form in iyzico's sandbox when the keys are set, PAYMENT_IYZICO_BASE_URL is the
// sandbox and the keys are sandbox keys (`sandbox-...`); skipped without keys. Otherwise it
// refuses to run, so it never takes real money. It prints nothing: no key, no token.
const env = testTool.envOf('PAYMENT_IYZICO');
const isSet = env['apiKey'] !== undefined && env['secretKey'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-iyzico',
    target: 'iyzico Payment API (sandbox)',
    kind: 'account',
  });
  test('[payment-t159] opens a checkout form in the sandbox and reads it', async () => {
    assert.equal(
      env['baseUrl'],
      PAYMENT_IYZICO_SANDBOX_BASE_URL,
      'PAYMENT_IYZICO_BASE_URL is not the sandbox; the live test runs only there',
    );
    assert.ok(
      String(env['apiKey']).startsWith('sandbox-') &&
        String(env['secretKey']).startsWith('sandbox-'),
      'PAYMENT_IYZICO_API_KEY and _SECRET_KEY are not sandbox keys',
    );
    attachFetch();
    const payment = PaymentIyzico.configure(PAYMENT_IYZICO_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'TRY' },
        reference: `leyyo-live-${String(Date.now())}`,
        returnUrl: 'https://velo.example/payments/callback',
        customer: CUSTOMER,
      });
      assert.ok(checkout.url.startsWith('https://'));
      assert.notEqual(checkout.id, '');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
