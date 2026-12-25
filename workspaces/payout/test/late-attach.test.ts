import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, Injectable, OnBootstrap, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { PayoutHost, PayoutNotFoundError, payouts } from '@leyyo/payment-payout';
import { FakePayout } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  payouts.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const attached: FakePayout[] = [];

/** An application class whose bootstrap hook runs after `PayoutHost` took its list. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [PayoutHost] })
  attach(): void {
    attached.push(
      FakePayout.create('late').configure({ eager: true }).attach(),
      FakePayout.create('cold').configure({ eager: false }).attach(),
    );
  }
}

describe('connections attached after the host took its list (record-39)', () => {
  test('[payment-t565] a connection attached late joins: eager opened at start, any other by its first call, health-checked, closed at shutdown', async () => {
    const infra = testTool.infra();
    config.load({ sources: [testTool.source({}, 'env')] });
    const lifecycle = testTool.lifecycle([PayoutHost, AppSetup]);
    await lifecycle.start();
    const [late, cold] = attached;
    assert.ok(late !== undefined && cold !== undefined);
    assert.equal(late.isConnected, true);
    assert.ok(infra.checks.has('payout-late'));
    assert.ok(infra.checks.has('payout-cold'));
    assert.equal(cold.isConnected, false);
    // Its first call opens it: the provider answers, not a 503 of a connection that never opened.
    await assert.rejects(cold.get('none'), PayoutNotFoundError);
    assert.equal(cold.isConnected, true);
    // Attached while the application runs.
    const runtime = FakePayout.create('runtime').configure({ eager: true }).attach();
    await testTool.until(() => runtime.isConnected);
    await lifecycle.stop();
    assert.deepEqual(
      [late.isConnected, cold.isConnected, runtime.isConnected],
      [false, false, false],
    );
    FakePayout.create('after').configure({ eager: true }).attach();
    await testTool.flush();
    assert.equal(connections.find('payout', 'after'), undefined);
  });
});
