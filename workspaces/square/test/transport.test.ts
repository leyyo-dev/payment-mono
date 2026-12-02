import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentSquare } from '@leyyo/payment-square';

describe('transport policy (common-1660)', () => {
  test('[payment-t340] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'square',
      attach: (name, address, insecure) =>
        PaymentSquare.named(name)
          .configure({ accessToken: 't', locationId: 'L1', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
