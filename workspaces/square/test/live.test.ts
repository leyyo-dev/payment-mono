import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_SQUARE_CONFIG, PaymentSquare } from '@leyyo/payment-square';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Square's sandbox when PAYMENT_SQUARE_ACCESS_TOKEN, PAYMENT_SQUARE_LOCATION_ID and
// PAYMENT_SQUARE_IS_SANDBOX=true are set; skipped otherwise. Without PAYMENT_SQUARE_IS_SANDBOX=true
// (and no PAYMENT_SQUARE_BASE_URL) it refuses to run, so it never moves real money. It prints
// nothing.
const env = testTool.envOf('PAYMENT_SQUARE');
const isSet = env['accessToken'] !== undefined && env['locationId'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-square',
    target: 'Square API 2026-11-18 (sandbox)',
    kind: 'account',
  });
  test('[payment-t231] pays with the sandbox nonce, refunds a part and opens a payment link', async () => {
    assert.ok(
      env['isSandbox'] === 'true' && env['baseUrl'] === undefined,
      'PAYMENT_SQUARE_IS_SANDBOX is not true; the live test runs only in the sandbox',
    );
    attachFetch();
    const payment = PaymentSquare.configure(PAYMENT_SQUARE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const amount = { value: 1050, currency: 'USD' };
      const reference = `leyyo-${String(Date.now())}`;
      // cnon:card-nonce-ok: Square's sandbox source id of a card that is accepted.
      const made = await payment.create({
        amount,
        reference,
        paymentMethod: 'cnon:card-nonce-ok',
        capture: 'manual',
      });
      assert.equal(made.status, 'authorized');
      assert.equal((await payment.capture({ paymentId: made.id })).status, 'succeeded');
      const refund = await payment.refund({
        paymentId: made.id,
        amount: { value: 100, currency: 'USD' },
      });
      assert.notEqual(refund.id, '');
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
