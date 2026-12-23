import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { PAYMENT_WECHATPAY_CONFIG, PaymentWechatpay } from '@leyyo/payment-wechatpay';
import { attachFetch } from './fake-api.ts';
import { vitestKit } from '@leyyo/test/vitest';

// WeChat Pay API v3 has no sandbox, so this test runs against the merchant's real account, and
// only when PAYMENT_WECHATPAY_LIVE_TEST=native-order is set besides the keys: it places a Native
// order of 0.01 CNY (a QR code text; no money moves unless someone scans and pays it), reads it,
// and closes it at once. It prints nothing: no key, no code.
const env = testTool.envOf('PAYMENT_WECHATPAY');
const isSet =
  env['mchid'] !== undefined &&
  env['privateKey'] !== undefined &&
  process.env['PAYMENT_WECHATPAY_LIVE_TEST'] === 'native-order';

afterAll(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/payment-wechatpay',
    target: 'WeChat Pay API v3 (live account, the API has no sandbox)',
    kind: 'account',
  });
  test('[payment-t256] places a Native order of 0.01 CNY, reads it and closes it', async () => {
    assert.notEqual(env['mode'], 'h5', 'the live test places a Native order only');
    attachFetch();
    const payment = PaymentWechatpay.configure(PAYMENT_WECHATPAY_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await payment.connect();
    const reference = `leyyo${String(Date.now())}`;
    try {
      const checkout = await payment.checkout({
        amount: { value: 1, currency: 'CNY' },
        reference,
        description: 'leyyo live test',
        returnUrl: 'https://velo.example/payments/return',
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      });
      assert.ok(checkout.url.startsWith('weixin://'));
      assert.equal((await payment.get(reference)).status, 'pending');
      assert.equal((await payment.cancel({ paymentId: reference })).status, 'canceled');
    } finally {
      await payment.close();
    }
  }, 60_000);
});
