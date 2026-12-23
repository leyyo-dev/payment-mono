import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { PaymentNotFoundError, payments } from '@leyyo/payment';
import { PAYMENT_MERCADOPAGO_CONFIG, PaymentMercadopago } from '@leyyo/payment-mercadopago';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against Mercado Pago when PAYMENT_MERCADOPAGO_ACCESS_TOKEN and
// PAYMENT_MERCADOPAGO_TEST_CURRENCY (the currency of the account's country: BRL, ARS, MXN, ...)
// are set; skipped otherwise. Only test credentials (TEST-...) or the token of a test user run
// it; a token of a test user cannot be told from a real one, so give only such a token. It
// creates a Checkout Pro preference and reads an unknown payment: no money moves. It prints
// nothing: no token, no id.
const env = testTool.envOf('PAYMENT_MERCADOPAGO');
const isSet = env['accessToken'] !== undefined && env['testCurrency'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-mercadopago',
    target: 'Mercado Pago API v1 (test credentials or a test user)',
    kind: 'account',
  });
  test('[payment-t160] creates a preference and reads an unknown payment as not found', async () => {
    attachFetch();
    const payment = PaymentMercadopago.configure(PAYMENT_MERCADOPAGO_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      const checkout = await payment.checkout({
        amount: { value: 1050, currency: env['testCurrency'] ?? 'BRL' },
        reference: `leyyo-${String(Date.now())}`,
        description: 'leyyo payment-mercadopago live test',
        returnUrl: 'https://velo.example/return',
      });
      assert.ok(checkout.url.startsWith('https://'));
      await assert.rejects(payment.get('1'), PaymentNotFoundError);
    } finally {
      await payment.close();
    }
  }, 60_000);
});
