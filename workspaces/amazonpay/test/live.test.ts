import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { PaymentNotFoundError, payments } from '@leyyo/payment';
import { PAYMENT_AMAZONPAY_CONFIG, PaymentAmazonpay } from '@leyyo/payment-amazonpay';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// Signs a call to Amazon Pay's sandbox when the keys are set: it reads a Checkout Session that
// does not exist and expects ResourceNotFound, which proves the signature (a wrong one is
// InvalidRequestSignature). It runs only with a sandbox key id (`SANDBOX-...`) or with
// PAYMENT_AMAZONPAY_IS_SANDBOX=true for a key id without a prefix, so it never touches the live
// environment; it moves no money and prints nothing.
const env = testTool.envOf('PAYMENT_AMAZONPAY');
const isSet =
  env['publicKeyId'] !== undefined &&
  env['privateKey'] !== undefined &&
  env['region'] !== undefined;

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-amazonpay',
    target: 'Amazon Pay API v2 (sandbox)',
    kind: 'account',
  });
  test('[payment-t71] a signed call to the sandbox', async () => {
    const keyId = String(env['publicKeyId']).toUpperCase();
    assert.ok(
      keyId.startsWith('SANDBOX-') ||
        (!keyId.startsWith('LIVE-') && String(env['isSandbox']) === 'true'),
      'the key id is no sandbox key id (SANDBOX-...) and PAYMENT_AMAZONPAY_IS_SANDBOX is not true',
    );
    attachFetch();
    const payment = PaymentAmazonpay.configure(PAYMENT_AMAZONPAY_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    try {
      await assert.rejects(
        payment.get('00000000-0000-4000-8000-000000000000'),
        PaymentNotFoundError,
      );
    } finally {
      await payment.close();
    }
  }, 60_000);
});
