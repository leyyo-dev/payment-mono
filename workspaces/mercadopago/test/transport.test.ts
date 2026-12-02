import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentMercadopago } from '@leyyo/payment-mercadopago';

describe('transport policy (common-1660)', () => {
  test('[payment-t334] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'mercadopago',
      attach: (name, address, insecure) =>
        PaymentMercadopago.named(name)
          .configure({ accessToken: 't', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
