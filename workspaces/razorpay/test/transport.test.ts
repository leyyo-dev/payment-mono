import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentRazorpay } from '@leyyo/payment-razorpay';

describe('transport policy (common-1660)', () => {
  test('[payment-t339] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'razorpay',
      attach: (name, address, insecure) =>
        PaymentRazorpay.named(name)
          .configure({ keyId: 'id', keySecret: 's', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
