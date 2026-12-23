import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import {
  PAYMENT_BRAINTREE_CONFIG,
  PAYMENT_BRAINTREE_SANDBOX_URL,
  PaymentBraintree,
} from '@leyyo/payment-braintree';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Braintree's sandbox when PAYMENT_BRAINTREE_PUBLIC_KEY, PAYMENT_BRAINTREE_PRIVATE_KEY
// and PAYMENT_BRAINTREE_CURRENCY are set; skipped otherwise. PAYMENT_BRAINTREE_BASE_URL must be the
// sandbox's address (https://payments.sandbox.braintree-api.com): production never runs here. It
// pays with the sandbox nonce `fake-valid-nonce` and prints nothing.
const env = testTool.envOf('PAYMENT_BRAINTREE');
const isSet =
  env['publicKey'] !== undefined &&
  env['privateKey'] !== undefined &&
  env['currency'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-braintree',
    target: 'Braintree GraphQL API 2019-01-01 (sandbox)',
    kind: 'account',
  });
  test('[payment-t118] authorizes, captures in part and reads a sandbox payment', async () => {
    assert.equal(
      env['baseUrl'],
      PAYMENT_BRAINTREE_SANDBOX_URL,
      'PAYMENT_BRAINTREE_BASE_URL is not the sandbox; the live test runs only in the sandbox',
    );
    attachFetch();
    const payment = PaymentBraintree.configure(PAYMENT_BRAINTREE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      await payment.ping();
      const currency = env['currency'] ?? '';
      const made = await payment.create({
        amount: { value: 1000, currency },
        reference: `leyyo-live-${String(Date.now())}`,
        paymentMethod: 'fake-valid-nonce',
        capture: 'manual',
      });
      assert.equal(made.status, 'authorized');
      const captured = await payment.capture({
        paymentId: made.id,
        amount: { value: 900, currency },
      });
      assert.equal(captured.status, 'succeeded');
      const read = await payment.get(made.id);
      assert.equal(read.id, made.id);
    } finally {
      await payment.close();
    }
  }, 60_000);
});
