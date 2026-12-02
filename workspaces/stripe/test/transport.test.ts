import { describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, transportPolicy } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { payments } from '@leyyo/payment';
import { paymentTransportCheck } from '@leyyo/payment-testing';
import { PAYMENT_STRIPE_CONFIG, PaymentStripe } from '@leyyo/payment-stripe';

describe('transport policy (common-1660)', () => {
  test('[payment-t341] an http:// baseUrl off loopback is refused at attach in production, accepted with insecure; loopback and https go as they are', () => {
    const accepted = paymentTransportCheck({
      kind: 'stripe',
      attach: (name, address, insecure) =>
        PaymentStripe.named(name)
          .configure({ secretKey: 'sk', baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });

  test('[payment-t327] PAYMENT_STRIPE_INSECURE_REASON gives a config its exception when it is read at start; without it the address is refused', () => {
    onTestFinished(() => {
      payments.$testReset();
      config.$testReset();
      transportPolicy.$testReset();
    });
    const load = (extra: Record<string, string>): void => {
      config.$testReset();
      payments.$testReset();
      config.load({
        sources: [
          testTool.source({
            DEPLOY_ENV: 'production',
            PAYMENT_STRIPE_SECRET_KEY: 'sk',
            PAYMENT_STRIPE_BASE_URL: 'http://api.vendor.example',
            ...extra,
          }),
        ],
      });
    };
    load({});
    assert.equal(
      testTool.codeOf(() =>
        PaymentStripe.configure(PAYMENT_STRIPE_CONFIG).attach().$leyyo.options(),
      ),
      'leyyo.core.transport.refused',
    );
    load({ PAYMENT_STRIPE_INSECURE_REASON: 'a fake of the provider on a closed network' });
    PaymentStripe.configure(PAYMENT_STRIPE_CONFIG).attach().$leyyo.options();
    testMatch.like(transportPolicy.exceptions(), [
      { kind: 'stripe', name: 'main', reason: 'a fake of the provider on a closed network' },
    ]);
  });
});
