import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, ConfigLoadError, config, connections, Field, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentHost,
  type PaymentOptions,
  type PaymentSettings,
  PaymentSetup,
  PaymentUnavailableError,
  payments,
} from '@leyyo/payment';
import { PaymentMemory, type PaymentMemoryOptions } from '@leyyo/payment/testing';

afterEach(async () => {
  await reset();
});

/** Back to a process without connections or config. */
async function reset(): Promise<void> {
  connections.$testReset();
  payments.$testReset();
  config.$testReset();
  await testResets.$testRun();
}

const CHECKOUT = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
};

@Config('payment.test.LazyMemoryConfig', { prefix: 'PAYMENT_LAZY_MEMORY', onDemand: true })
class LazyMemoryConfig implements PaymentOptions {
  @Field('leyyo.core.Integer | undefined')
  callTimeoutMs: number | undefined;
  @Field('boolean | undefined')
  eager: boolean | undefined;
}

/** A memory connection that reads `PAYMENT_LAZY_MEMORY_*`, like a driver with a config class. */
class LazyMemory extends PaymentMemory {
  static createLazy(name?: string): PaymentSetup<LazyMemory, PaymentMemoryOptions> {
    return new PaymentSetup<LazyMemory, PaymentMemoryOptions>(
      name,
      (settings, n) => new LazyMemory(n, settings),
      LazyMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentMemoryOptions, PaymentMemoryOptions>,
  ) {
    super(name, settings, undefined);
  }
}

describe('payment connections opened on their first operation', () => {
  test('[payment-t307] a connection stays closed at start, healthy while optional (a required one is opened by its check), and opens on its first operation, once for concurrent ones', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const main = PaymentMemory.create().configure({ eager: false }).optional().attach();
    const needed = PaymentMemory.create('needed').configure({ eager: false }).attach();
    const host = new PaymentHost();
    await host.connect();
    try {
      assert.equal(main.isConnected, false);
      assert.equal(connections.find('payment', 'main')?.isIdle, true);
      const check = infra.checks.get('payment-main');
      assert.ok(check !== undefined);
      testMatch.same(await check.check(new AbortController().signal), {
        status: 'UP',
        details: { connection: 'idle' },
      });
      const open = vi.spyOn(main, 'connect');
      const checkouts = await Promise.all([1, 2, 3].map(() => main.checkout(CHECKOUT)));
      assert.equal(main.isConnected, true);
      // One open of the connection: `connect` is called by its first use only.
      assert.equal(open.mock.calls.length, 1);
      assert.equal(checkouts.length, 3);
      assert.equal(main.records.length, 3);
      assert.equal(connections.find('payment', 'main')?.isIdle, false);
      await check.check(new AbortController().signal);
      // A required connection left idle is opened by its check, so a server that is down reads
      // DOWN before the first call.
      assert.equal(needed.isConnected, false);
      // A ping resolves with nothing: the check holds.
      assert.equal(
        await infra.checks.get('payment-needed')?.check(new AbortController().signal),
        undefined,
      );
      assert.equal(needed.isConnected, true);
    } finally {
      await host.close();
    }
  });

  test('[payment-t308] a wrong config still stops the start of a connection that would open later', async () => {
    config.load({ sources: [testTool.source({ PAYMENT_LAZY_MEMORY_CALL_TIMEOUT_MS: 'many' })] });
    const lazy = LazyMemory.createLazy().configure(LazyMemoryConfig).attach();
    await assert.rejects(new PaymentHost().connect(), ConfigLoadError);
    assert.equal(lazy.isConnected, false);
  });

  test('[payment-t309] an eager connection opens at start, by its option or its key; PAYMENT_EAGER wins over both', async () => {
    config.load({ sources: [testTool.source({ PAYMENT_LAZY_MEMORY_EAGER: 'true' })] });
    const byOption = PaymentMemory.create('by-option').configure({ eager: true }).attach();
    const byKey = LazyMemory.createLazy().configure(LazyMemoryConfig).attach();
    const lazy = PaymentMemory.create('lazy').configure({ eager: false }).attach();
    let host = new PaymentHost();
    await host.connect();
    testMatch.same(
      [byOption.isConnected, byKey.isConnected, lazy.isConnected],
      [true, true, false],
    );
    await host.close();
    await reset();

    // The area key wins over the option, either way.
    config.load({ sources: [testTool.source({ PAYMENT_EAGER: 'false' })] });
    const heldBack = PaymentMemory.create().configure({ eager: true }).attach();
    host = new PaymentHost();
    await host.connect();
    assert.equal(heldBack.isConnected, false);
    await host.close();
    await reset();

    config.load({ sources: [testTool.source({ PAYMENT_EAGER: 'true' })] });
    const forced = PaymentMemory.create().configure({ eager: false }).attach();
    host = new PaymentHost();
    await host.connect();
    assert.equal(forced.isConnected, true);
    await host.close();
  });

  test('[payment-t310] a payment connection is outbound: no inbound user, no native before its first use, no open after shutdown', async () => {
    config.load({ sources: [testTool.source()] });
    const main = PaymentMemory.create().configure({ eager: false }).attach();
    assert.equal(main.direction, 'outbound');
    const host = new PaymentHost();
    await host.connect();
    const connection = connections.find('payment', 'main');
    assert.ok(connection !== undefined);
    assert.equal(
      testTool.codeOf(() => {
        connection.use('PaymentListener', 'inbound');
      }),
      'leyyo.core.connections.inbound-on-outbound',
    );
    assert.equal(
      testTool.codeOf(() => main.native),
      'leyyo.payment.not-open',
    );
    assert.equal(main.isConnected, false);
    await host.close();
    // Its area is stopped at shutdown: a late operation never opens it again.
    await assert.rejects(main.checkout(CHECKOUT), PaymentUnavailableError);
    assert.equal(main.isConnected, false);
  });

  test('[payment-t312] a memory connection opens at start, so its native reads at once; eager: false or PAYMENT_EAGER=false leave it for its first use', async () => {
    config.load({ sources: [testTool.source()] });
    const memory = PaymentMemory.create('memory').configure({}).attach();
    const lazy = PaymentMemory.create('lazy').configure({ eager: false }).attach();
    assert.equal(memory.$leyyo.isEager(), true);
    assert.equal(lazy.$leyyo.isEager(), false);
    const host = new PaymentHost();
    await host.connect();
    try {
      assert.equal(memory.isConnected, true);
      assert.equal(connections.find('payment', 'memory')?.isIdle, false);
      assert.equal(memory.native.size, 0);
      assert.equal(lazy.isConnected, false);
      assert.equal(
        testTool.codeOf(() => lazy.native),
        'leyyo.payment.not-open',
      );
    } finally {
      await host.close();
    }
    await reset();

    // The area's key still wins over the default of the memory driver.
    config.load({ sources: [testTool.source({ PAYMENT_EAGER: 'false' })] });
    const held = PaymentMemory.create('held').configure({}).attach();
    assert.equal(held.$leyyo.isEager(), false);
  });
});
