import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, ServiceUnavailableError, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentDeclinedError,
  PaymentHost,
  PaymentInvalidError,
  PaymentQuotaError,
  PaymentUnavailableError,
  payments,
} from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';

afterEach(async () => {
  connections.$testReset();
  payments.$testReset();
  config.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

const CHECKOUT = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
};

/** An optional memory connection opened by a host. */
async function opened(): Promise<{ payment: PaymentMemory; host: PaymentHost }> {
  config.load({ sources: [testTool.source()] });
  const payment = PaymentMemory.create('eu').configure({}).optional().attach();
  const host = new PaymentHost();
  await host.connect();
  return { payment, host };
}

describe('health checks', () => {
  test('[payment-t92] every connection gets a non-critical check in healthChecks of the core', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    PaymentMemory.create().configure({}).attach();
    const host = new PaymentHost();
    await host.connect();
    const check = infra.checks.get('payment-main');
    assert.ok(check !== undefined);
    assert.equal(check.critical, false);
    await check.check(new AbortController().signal);
    await host.close();
  });

  test('[payment-t93] a refused credential, a quota, a decline or an invalid request leaves the connection up', async () => {
    const { payment, host } = await opened();
    payment.failNext(new PaymentAuthenticationError({ connection: 'eu', op: 'checkout' }));
    await assert.rejects(payment.checkout(CHECKOUT), PaymentAuthenticationError);
    payment.failNext(new PaymentQuotaError({ connection: 'eu', op: 'checkout' }));
    await assert.rejects(payment.checkout(CHECKOUT), PaymentQuotaError);
    payment.failNext(new PaymentDeclinedError({ connection: 'eu', op: 'checkout' }));
    await assert.rejects(payment.checkout(CHECKOUT), PaymentDeclinedError);
    await assert.rejects(
      payment.checkout({ ...CHECKOUT, amount: { value: 0, currency: 'EUR' } }),
      PaymentInvalidError,
    );
    assert.equal(connections.find('payment', 'eu')?.isUp, true);
    await host.close();
  });

  test('[payment-t94] an unavailable provider marks it down; one of another service does not', async () => {
    const { payment, host } = await opened();
    const foreign = new ServiceUnavailableError();
    payment.failNext(foreign);
    assert.equal(await testTool.rejectionOf(payment.checkout(CHECKOUT)), foreign);
    assert.equal(connections.find('payment', 'eu')?.isUp, true);
    payment.failNext(new PaymentUnavailableError({ connection: 'eu', op: 'checkout' }));
    await assert.rejects(payment.checkout(CHECKOUT), PaymentUnavailableError);
    assert.equal(connections.find('payment', 'eu')?.isUp, false);
    // Down: the next call fails at once, without reaching the driver.
    await assert.rejects(payment.checkout(CHECKOUT), PaymentUnavailableError);
    assert.equal(payment.records.length, 0);
    await host.close();
  });
});
