import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { Config, config, connections, Field, testResets, type HookSet } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentConnectionScopeItems,
  PaymentHost,
  PaymentSetup,
  payments,
  type PaymentConnectionScope,
  type PaymentHook,
  type PaymentOptions,
  type PaymentSettings,
} from '@leyyo/payment';
import { PaymentMemory, type PaymentMemoryOptions } from '@leyyo/payment/testing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

const CHECKOUT = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
};

afterEach(async () => {
  connections.$testReset();
  payments.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

@Config('payment.test.ScopedMemoryConfig', { prefix: 'PAYMENT_SCOPED_MEMORY', onDemand: true })
class ScopedMemoryConfig implements PaymentOptions {
  @Field('leyyo.core.Integer')
  callTimeoutMs!: number;
}

/**
 * A memory connection with a config whose options ask for a client per request, as a driver that
 * turns its config's values (`toOptions`) might.
 */
class ScopedMemory extends PaymentMemory {
  static scoped(
    name?: string,
  ): PaymentSetup<ScopedMemory, PaymentMemoryOptions, ScopedMemoryConfig> {
    return new PaymentSetup<ScopedMemory, PaymentMemoryOptions, ScopedMemoryConfig>(
      name,
      (settings, n, _library, hooks) => new ScopedMemory(n, settings, hooks),
      ScopedMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentMemoryOptions, PaymentMemoryOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override toOptions(values: PaymentMemoryOptions): PaymentMemoryOptions {
    return { callTimeoutMs: values.callTimeoutMs, connectionScope: 'request' };
  }
}

/** A memory connection that opens a client per request, as an edge driver would. */
class EdgeMemory extends PaymentMemory {
  static edge(name?: string): PaymentSetup<EdgeMemory, PaymentMemoryOptions> {
    return new PaymentSetup<EdgeMemory, PaymentMemoryOptions>(
      name,
      (settings, n, _library, hooks) => new EdgeMemory(n, settings, hooks),
      undefined,
    );
  }

  protected override get connectionScopes(): readonly PaymentConnectionScope[] {
    return ['process', 'request'];
  }
}

describe('connection scope', () => {
  test('[payment-t313] a connection runs for the process; a driver without request refuses it at attach, or at start from a config; the lazy open stays', async () => {
    config.load({ sources: [testTool.source()] });
    const main = PaymentMemory.create('main').configure({}).attach();
    const given = PaymentMemory.create('given')
      .configure({ connectionScope: 'process', eager: false })
      .attach();
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    // The scope does not change when a connection opens (dsr.3.8): read at start, opened on use.
    const host = new PaymentHost();
    await host.connect();
    assert.equal(main.isConnected, true);
    assert.equal(given.isConnected, false);
    await given.checkout(CHECKOUT);
    assert.equal(given.isConnected, true);
    await host.close();
    assert.equal(
      testTool.codeOf(() =>
        PaymentMemory.create('edge').configure({ connectionScope: 'request' }).attach(),
      ),
      'leyyo.payment.unsupported-scope',
    );

    connections.$testReset();
    payments.$testReset();
    config.$testReset();
    ScopedMemory.scoped().configure(ScopedMemoryConfig).attach();
    config.load({ sources: [testTool.source({ PAYMENT_SCOPED_MEMORY_CALL_TIMEOUT_MS: '1000' })] });
    assert.equal(
      await testTool.rejectionCodeOf(new PaymentHost().connect()),
      'leyyo.payment.unsupported-scope',
    );
  });

  test('[payment-t314] a driver that runs per request takes the request scope, never eager; every scope has a text', async () => {
    config.load({ sources: [testTool.source()] });
    // The memory driver is eager by default; under the request scope that default is ignored.
    const edge = EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    assert.equal(edge.connectionScope, 'request');
    const host = new PaymentHost();
    await host.connect();
    assert.equal(edge.isConnected, false);
    await edge.checkout(CHECKOUT);
    assert.equal(edge.isConnected, true);
    await host.close();

    // Never eager with the request scope: `eager: true` is refused at attach, `PAYMENT_EAGER` at
    // start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeMemory.edge('eager').configure({ connectionScope: 'request', eager: true }).attach(),
      ),
      'leyyo.payment.eager-request',
    );
    connections.$testReset();
    payments.$testReset();
    config.$testReset();
    EdgeMemory.edge('edge').configure({ connectionScope: 'request' }).attach();
    config.load({ sources: [testTool.source({ PAYMENT_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new PaymentHost().connect()),
      'leyyo.payment.eager-request',
    );

    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.payment.PaymentConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...PaymentConnectionScopeItems].sort());
  });
});
