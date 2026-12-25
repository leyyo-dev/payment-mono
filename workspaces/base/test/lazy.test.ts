import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, ConfigLoadError, config, connections, Field, testResets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentHost,
  type PaymentOptions,
  type PaymentSettings,
  PaymentSetup,
  payments,
} from '@leyyo/payment';
import { PaymentMemory, type PaymentMemoryOptions } from '@leyyo/payment/testing';
import { FakePayment } from './fake.ts';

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

  test('[payment-t310] a payment connection is outbound: no inbound user', async () => {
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
    await host.close();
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

describe('an open that takes too long', () => {
  test('[payment-t549] it fails at its deadline, so the next call opens again; the client that opens late is closed', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const connection = FakePayment.create().configure({}).attach();
    const host = new PaymentHost();
    await host.connect();
    const gate = Promise.withResolvers<undefined>();
    connection.openGate = gate.promise;
    await testTool.rejectionOf(
      connection.create({ amount: { value: 100, currency: 'EUR' }, reference: 'O-1001' }),
    );
    await testTool.settle(5);
    connection.openGate = undefined;
    await connection.create({ amount: { value: 100, currency: 'EUR' }, reference: 'O-1001' });
    const live = connection.native;
    gate.resolve(undefined);
    await testTool.settle(5);
    assert.equal(connection.native, live);
    testMatch.same(
      connection.openedClients.map((c) => c.isClosed),
      [false, true],
    );
    // A signal aborted before opens nothing.
    await connection.close();
    await assert.rejects(connection.connect(AbortSignal.abort()));
    assert.equal(connection.isConnected, false);
    await host.close();
  });
});
