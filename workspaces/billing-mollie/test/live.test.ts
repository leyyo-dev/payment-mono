import { afterAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, provider } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { billings } from '@leyyo/billing';
import { BILLING_MOLLIE_CONFIG, BillingMollie } from '@leyyo/billing-mollie';
import { vitestKit } from '@leyyo/test/vitest';
import { attachFetch } from './fake-api.ts';

// Runs against Mollie's test mode when BILLING_MOLLIE_API_KEY and BILLING_MOLLIE_TEST_CUSTOMER_ID (a
// customer of the test mode with a valid mandate) are set; skipped otherwise. It prints nothing.
const env = testTool.envOf('BILLING_MOLLIE');
const isSet = env['apiKey'] !== undefined && env['testCustomerId'] !== undefined;

afterAll(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  config.$testReset();
});

describe.skipIf(!isSet)('live', () => {
  vitestKit.useRealRun({
    package: '@leyyo/billing-mollie',
    target: 'Mollie API v2 (test mode)',
    kind: 'account',
  });
  test('[payment-t532] subscribes a customer with a mandate, changes the amount, lists and cancels', async () => {
    assert.ok(
      (env['apiKey'] ?? '').startsWith('test_'),
      'the key of BILLING_MOLLIE is not a test key; the live test runs only in test mode',
    );
    attachFetch();
    const billing = BillingMollie.configure(BILLING_MOLLIE_CONFIG).attach();
    config.load({ sources: [envSource()] });
    await billing.connect();
    try {
      const customerId = env['testCustomerId'] ?? '';
      const plan = {
        name: `leyyo live ${String(Date.now())}`,
        amount: { value: 1050, currency: 'EUR' },
        interval: { unit: 'month' },
      } as const;
      const made = await billing.subscribe({
        customerId,
        items: [{ plan }],
        reference: 'leyyo-live',
        trialDays: 30,
      });
      const subscriptionId = made.id;
      assert.equal(made.reference, 'leyyo-live');
      const amount = { value: 1550, currency: 'EUR' };
      const changed = await billing.change({
        subscriptionId,
        items: [{ plan: { ...plan, amount } }],
      });
      assert.equal(changed.items[0]?.unitAmount?.value, 1550);
      assert.ok((await billing.list(customerId)).some((s) => s.id === subscriptionId));
      const canceled = await billing.cancel({ subscriptionId, at: 'now' });
      assert.equal(canceled.status, 'canceled');
    } finally {
      await billing.close();
    }
  }, 60_000);
});
