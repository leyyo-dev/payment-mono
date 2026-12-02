import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PaymentAdyen } from '@leyyo/payment-adyen';

describe('transport policy (common-1660)', () => {
  test('[payment-t328] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'adyen',
      attach: (name, address, insecure) =>
        PaymentAdyen.named(name)
          .configure({ apiKey: 'k', merchantAccount: 'VeloECOM', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});
