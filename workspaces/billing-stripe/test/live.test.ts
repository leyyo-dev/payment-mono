import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { billings } from '@leyyo/billing';
import { BILLING_STRIPE_CONFIG, BillingStripe } from '@leyyo/billing-stripe';
import { stripeWire, type StripeFields } from '@leyyo/payment-stripe';
import { vitestKit } from '@leyyo/test/vitest';
import { attachFetch } from './fake-api.ts';

// Runs against Stripe's test mode when BILLING_STRIPE_SECRET_KEY is set; skipped otherwise. Only a
// test key runs it. It makes its own customer and price in the test mode and prints nothing.
const env = testTool.envOf('BILLING_STRIPE');
const isSet = env['secretKey'] !== undefined;

afterAll(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/billing-stripe',
    target: 'Stripe API v1 (test mode)',
    kind: 'account',
  });
  test('[payment-t530] subscribes a test customer to a test price, changes, cancels at the end and resumes, reads the invoice and cancels', async () => {
    assert.ok(
      /^(sk|rk)_test_/.test(env['secretKey'] ?? ''),
      'the key of BILLING_STRIPE is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const billing = BillingStripe.configure(BILLING_STRIPE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await billing.connect();
    try {
      const post = async (path: string, fields: StripeFields): Promise<string> => {
        const { body } = await billing.native.post<{ id: string }>(
          `v1/${path}`,
          stripeWire.encode(fields),
          { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } },
        );
        return body.id;
      };
      // tok_visa: Stripe's test token of a Visa card.
      const method = await post('payment_methods', { type: 'card', card: { token: 'tok_visa' } });
      const customerId = await post('customers', {
        payment_method: method,
        invoice_settings: { default_payment_method: method },
      });
      const product = await post('products', { name: 'leyyo live test' });
      const priceId = await post('prices', {
        product,
        unit_amount: 1050,
        currency: 'eur',
        recurring: { interval: 'month' },
      });
      const reference = `leyyo-live-${String(Date.now())}`;
      const made = await billing.subscribe({ customerId, items: [{ priceId }], reference });
      const subscriptionId = made.id;
      assert.equal(made.status, 'active');
      assert.equal(made.reference, reference);
      const changed = await billing.change({ subscriptionId, items: [{ priceId, quantity: 2 }] });
      assert.equal(changed.items[0]?.quantity, 2);
      const ending = await billing.cancel({ subscriptionId, at: 'period-end' });
      assert.ok(ending.endsAt instanceof Date);
      assert.equal((await billing.resume({ subscriptionId })).endsAt, undefined);
      assert.equal((await billing.invoices({ subscriptionId }))[0]?.status, 'paid');
      assert.equal((await billing.list(customerId)).length, 1);
      const canceled = await billing.cancel({ subscriptionId, at: 'now' });
      assert.equal(canceled.status, 'canceled');
    } finally {
      await billing.close();
    }
  }, 60_000);
});
