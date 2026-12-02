import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentCheckoutcom } from '@leyyo/payment-checkoutcom';

describe('transport policy (common-1660)', () => {
  test('[payment-t331] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'checkoutcom',
      attach: (name, address, insecure) =>
        PaymentCheckoutcom.named(name)
          .configure({ secretKey: 'sk', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
