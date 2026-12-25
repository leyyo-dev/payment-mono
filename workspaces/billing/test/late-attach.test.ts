import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, Injectable, OnBootstrap, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { BillingHost, BillingNotFoundError, billings } from '@leyyo/billing';
import { FakeBilling } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  billings.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const attached: FakeBilling[] = [];

/** An application class whose bootstrap hook runs after `BillingHost` took its list. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [BillingHost] })
  attach(): void {
    attached.push(
      FakeBilling.create('late').configure({ eager: true }).attach(),
      FakeBilling.create('cold').configure({ eager: false }).attach(),
    );
  }
}

describe('connections attached after the host took its list (record-39)', () => {
  test('[payment-t564] a connection attached late joins: eager opened at start, any other by its first call, health-checked, closed at shutdown', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source({}, 'env')] });
    const lifecycle = testTool.lifecycle([BillingHost, AppSetup]);
    await lifecycle.start();
    const [late, cold] = attached;
    assert.ok(late !== undefined && cold !== undefined);
    assert.equal(late.isConnected, true);
    assert.ok(infra.checks.has('billing-late'));
    assert.ok(infra.checks.has('billing-cold'));
    assert.equal(cold.isConnected, false);
    // Its first call opens it: the provider answers, not a 503 of a connection that never opened.
    await assert.rejects(cold.get('none'), BillingNotFoundError);
    assert.equal(cold.isConnected, true);
    // Attached while the application runs.
    const runtime = FakeBilling.create('runtime').configure({ eager: true }).attach();
    await testTool.until(() => runtime.isConnected);
    await lifecycle.stop();
    assert.deepEqual(
      [late.isConnected, cold.isConnected, runtime.isConnected],
      [false, false, false],
    );
    FakeBilling.create('after').configure({ eager: true }).attach();
    await testTool.flush();
    assert.equal(connections.find('billing', 'after'), undefined);
  });
});
