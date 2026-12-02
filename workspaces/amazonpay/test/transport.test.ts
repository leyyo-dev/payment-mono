import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentAmazonpay } from '@leyyo/payment-amazonpay';

describe('transport policy (common-1660)', () => {
  test('[payment-t329] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'amazonpay',
      attach: (name, address, insecure) =>
        PaymentAmazonpay.named(name)
          .configure({
            publicKeyId: 'id',
            privateKey: 'key',
            region: 'eu',
            baseUrl: address,
            insecure,
          })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
