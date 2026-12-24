import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BillingNotFoundError, billings } from '@leyyo/billing';
import { BILLING_PADDLE_CONFIG, BillingPaddle } from '@leyyo/billing-paddle';
import { vitestKit } from '@leyyo/test/vitest';
import { attachFetch } from './fake-api.ts';

// Runs against Paddle's sandbox when BILLING_PADDLE_API_KEY and BILLING_PADDLE_TEST_PRICE_ID (a
// recurring price of the sandbox's catalog) are set; skipped otherwise. A subscription needs a
// customer on Paddle Checkout, so only what the API does alone runs here. It prints nothing.
const env = testTool.envOf('BILLING_PADDLE');
const isSet = env['apiKey'] !== undefined && env['testPriceId'] !== undefined;

afterAll(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/billing-paddle',
    target: 'Paddle Billing API (sandbox)',
    kind: 'account',
  });
  test('[payment-t531] opens a checkout for a recurring price and is told of an unknown subscription', async () => {
    assert.ok(
      (env['apiKey'] ?? '').startsWith('pdl_sdbx_'),
      'the key of BILLING_PADDLE is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const billing = BillingPaddle.configure(BILLING_PADDLE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await billing.connect();
    try {
      const checkout = await billing.checkout({
        items: [{ priceId: env['testPriceId'] ?? '' }],
        reference: `leyyo-live-${String(Date.now())}`,
      });
      assert.match(checkout.id, /^txn_/);
      assert.match(checkout.url, /^https:\/\//);
      await assert.rejects(billing.get('sub_01hv8x29kz0t586xy6zn1a62ny'), BillingNotFoundError);
    } finally {
      await billing.close();
    }
  }, 60_000);
});
