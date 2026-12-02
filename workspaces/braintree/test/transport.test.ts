import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentBraintree } from '@leyyo/payment-braintree';

describe('transport policy (common-1660)', () => {
  test('[payment-t330] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'braintree',
      attach: (name, address, insecure) =>
        PaymentBraintree.named(name)
          .configure({
            publicKey: 'pub',
            privateKey: 'priv',
            currency: 'EUR',
            baseUrl: address,
            insecure,
          })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
