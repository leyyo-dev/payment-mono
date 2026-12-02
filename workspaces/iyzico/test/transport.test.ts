import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentIyzico } from '@leyyo/payment-iyzico';

describe('transport policy (common-1660)', () => {
  test('[payment-t333] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'iyzico',
      attach: (name, address, insecure) =>
        PaymentIyzico.named(name)
          .configure({ apiKey: 'k', secretKey: 's', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
