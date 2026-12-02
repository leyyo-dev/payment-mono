import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentWechatpay } from '@leyyo/payment-wechatpay';

describe('transport policy (common-1660)', () => {
  test('[payment-t342] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'wechatpay',
      attach: (name, address, insecure) =>
        PaymentWechatpay.named(name)
          .configure({
            mchid: '1900000001',
            appid: 'wx1',
            privateKey: 'key',
            serialNo: 'sn',
            apiV3Key: 'k',
            platformPublicKey: 'pk',
            notifyUrl: 'https://velo.example/notify',
            baseUrl: address,
            insecure,
          })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
