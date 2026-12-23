import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import {
  PAYMENT_CRAFTGATE_CONFIG,
  PAYMENT_CRAFTGATE_SANDBOX_BASE_URL,
  PaymentCraftgate,
} from '@leyyo/payment-craftgate';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Opens a checkout form in Craftgate's sandbox when the keys are set and PAYMENT_CRAFTGATE_BASE_URL
// is the sandbox; skipped otherwise. Against any other address it refuses to run, so it never
// takes real money. It prints nothing: no key, no token.
const env = testTool.envOf('PAYMENT_CRAFTGATE');
const isSet = env['apiKey'] !== undefined && env['secretKey'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-craftgate',
    target: 'Craftgate Payment API v1 (sandbox)',
    kind: 'account',
  });
  test('[payment-t143] opens a checkout form in the sandbox', async () => {
    assert.equal(
      env['baseUrl'],
      PAYMENT_CRAFTGATE_SANDBOX_BASE_URL,
      'PAYMENT_CRAFTGATE_BASE_URL is not the sandbox; the live test runs only there',
    );
    attachFetch();
    const payment = PaymentCraftgate.configure(PAYMENT_CRAFTGATE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: 'TRY' },
        reference: `leyyo-live-${String(Date.now())}`,
        returnUrl: 'https://velo.example/payments/callback',
      });
      assert.ok(checkout.url.startsWith('https://'));
      assert.notEqual(checkout.id, '');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
