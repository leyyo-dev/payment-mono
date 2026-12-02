import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentPaytr } from '@leyyo/payment-paytr';

describe('transport policy (common-1660)', () => {
  test('[payment-t338] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'paytr',
      attach: (name, address, insecure) =>
        PaymentPaytr.named(name)
          .configure({
            merchantId: '1',
            merchantKey: 'k',
            merchantSalt: 's',
            baseUrl: address,
            insecure,
          })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
