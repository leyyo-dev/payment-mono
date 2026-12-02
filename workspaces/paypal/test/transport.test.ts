import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentPaypal } from '@leyyo/payment-paypal';

describe('transport policy (common-1660)', () => {
  test('[payment-t337] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'paypal',
      attach: (name, address, insecure) =>
        PaymentPaypal.named(name)
          .configure({ clientId: 'id', clientSecret: 's', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
