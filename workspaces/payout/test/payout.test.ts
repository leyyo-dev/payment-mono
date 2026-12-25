import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool, type RecordingInfra } from '@leyyo/core/testing';
import {
  PayoutAuthenticationError,
  PayoutConflictError,
  PayoutInvalidError,
  PayoutNotFoundError,
  PayoutOutcomeUnknownError,
  PayoutProviderError,
  PayoutQuotaError,
  PayoutRejectedError,
  PayoutSignatureError,
  PayoutTimeoutError,
  PayoutUnavailableError,
  payoutMetrics,
  payouts,
  type PayoutCreateRequest,
  type PayoutErrorClass,
  PayoutHost,
} from '@leyyo/payment-payout';
import { PayoutMemory } from '@leyyo/payment-payout/testing';
import { FakePayout, fakeLibraryError } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  payoutMetrics.$testReset();
  payouts.$testReset();
  config.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

const PAYOUT: PayoutCreateRequest = {
  amount: { value: 1050, currency: 'EUR' },
  recipient: { kind: 'email', value: 'vendor@velo.example' },
  reference: 'W-1001',
};

/** A memory connection, open. */
async function opened(): Promise<PayoutMemory> {
  const payout = PayoutMemory.create().configure({}).attach();
  await payout.connect();
  return payout;
}

/** A fake connection with the error mapping of an HTTP driver, open. */
async function fake(callTimeoutMs?: number): Promise<FakePayout> {
  const payout = FakePayout.create('fake')
    .configure(callTimeoutMs === undefined ? {} : { callTimeoutMs })
    .attach();
  await payout.connect();
  return payout;
}

describe('requests', () => {
  test('[payment-t626] a first try in the future is refused, and always as expired where the provider has no keys', async () => {
    const connection = await opened();
    const create = (firstTriedAt: Date): Promise<unknown> =>
      connection.create({ ...PAYOUT, idempotencyKey: 'k-1001', firstTriedAt });
    const inMin = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);
    for (const lifetime of [3_600_000, undefined]) {
      Object.assign(connection, { keyLifetimesMs: { create: lifetime } });
      const wrong = await testTool.rejectionOf(create(inMin(2)));
      assert.ok(wrong instanceof PayoutInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'first-tried-at');
    }
    // Without keys at the provider every told repeat is refused, whatever its clock says.
    Object.assign(connection, { keyLifetimesMs: { create: 0 } });
    for (const minutes of [-1, 0, 0.5, 2, 60]) {
      const e = await testTool.rejectionOf(create(inMin(minutes)));
      assert.ok(e instanceof PayoutOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'key-expired');
    }
    assert.equal(connection.records.length, 0);
  });

  test('[payment-t454] create gives the driver the checked payout: the key, the decimal amount, only the fields of the recipient kind', async () => {
    const payout = await opened();
    const made = await payout.create({ ...PAYOUT, note: 'Rental share', idempotencyKey: 'w-1001' });
    testMatch.like(made, {
      id: 'memory-1',
      status: 'pending',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'W-1001',
    });
    testMatch.same(payout.records[0]?.wire, {
      idempotencyKey: 'w-1001',
      isKeyGiven: true,
      amount: { value: 1050, currency: 'EUR', exponent: 2, decimal: '10.50' },
      recipient: { kind: 'email', value: 'vendor@velo.example' },
      reference: 'W-1001',
      note: 'Rental share',
    });
    // Without a key one is generated; a bank account keeps its three parts, nothing else.
    await payout.create({
      amount: { value: 3500, currency: 'JPY' },
      reference: 'W-1002',
      recipient: {
        kind: 'bank-account',
        value: 'ignored',
        name: 'Asha Rao',
        accountNumber: '1121431121541121',
        bankCode: 'HDFC0000053',
      },
    });
    const second = payout.records[1]?.wire;
    assert.match(second?.idempotencyKey ?? '', /^[0-9a-f-]{36}$/);
    testMatch.like(second, { amount: { decimal: '3500', exponent: 0 } });
    testMatch.same(second?.recipient, {
      kind: 'bank-account',
      value: '',
      name: 'Asha Rao',
      accountNumber: '1121431121541121',
      bankCode: 'HDFC0000053',
    });
  });

  test('[payment-t455] invalid requests and a kind of recipient the driver does not pay never reach the driver', async () => {
    const payout = await fake();
    const cases: [string, unknown][] = [
      ['amount', { ...PAYOUT, amount: { value: 0, currency: 'EUR' } }],
      ['amount', { ...PAYOUT, amount: { value: 10.5, currency: 'EUR' } }],
      ['amount', { ...PAYOUT, amount: undefined }],
      ['currency', { ...PAYOUT, amount: { value: 5, currency: 'eur' } }],
      ['reference', { ...PAYOUT, reference: 'x'.repeat(41) }],
      ['reference', { ...PAYOUT, reference: 'W 1001' }],
      ['note', { ...PAYOUT, note: ' ' }],
      ['note', { ...PAYOUT, note: 'x'.repeat(256) }],
      ['idempotency-key', { ...PAYOUT, idempotencyKey: 'abc' }],
      ['idempotency-key', { ...PAYOUT, idempotencyKey: 'x'.repeat(37) }],
      ['recipient', { ...PAYOUT, recipient: undefined }],
      ['recipient', { ...PAYOUT, recipient: { kind: 'iban', value: 'x' } }],
      ['recipient', { ...PAYOUT, recipient: { kind: 'email', value: 'no-address' } }],
      ['recipient', { ...PAYOUT, recipient: { kind: 'account-id', value: 'a/b' } }],
      // Known kinds that the provider of this driver does not pay.
      ['recipient', { ...PAYOUT, recipient: { kind: 'phone', value: '+12025550142' } }],
      ['recipient', { ...PAYOUT, recipient: { kind: 'saved', value: 'fa_1' } }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payout.create(request as PayoutCreateRequest));
      assert.ok(e instanceof PayoutInvalidError, `${field}: ${String(e)}`);
      testMatch.like(e.params, { field, op: 'create', connection: 'fake', driver: 'memory' });
      // Never the recipient, and no key: nothing was sent that could be repeated.
      assert.equal(JSON.stringify(e.params).includes('velo.example'), false);
      assert.equal(e.params['idempotencyKey'], undefined);
    }
    const all = await opened();
    const bank = { kind: 'bank-account', name: 'Asha Rao', accountNumber: '112143112154' };
    for (const recipient of [
      { kind: 'phone', value: '02025550142' },
      bank,
      { ...bank, bankCode: 'HDFC 53' },
      { ...bank, bankCode: 'HDFC0000053', name: undefined },
    ]) {
      const e = await testTool.rejectionOf(
        all.create({ ...PAYOUT, recipient } as PayoutCreateRequest),
      );
      assert.ok(e instanceof PayoutInvalidError, JSON.stringify(recipient));
    }
    assert.equal((await testTool.rejectionOf(all.get('a b'))) instanceof PayoutInvalidError, true);
    assert.equal(payout.records.length + all.records.length, 0);
  });

  test('[payment-t456] a key pays once: the same request answers the first payout, another one is a conflict; get reads it', async () => {
    const payout = await opened();
    const first = await payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' });
    const again = await payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' });
    assert.equal(again.id, first.id);
    assert.equal(payout.records.length, 1);
    const other = await testTool.rejectionOf(
      payout.create({
        ...PAYOUT,
        amount: { value: 9999, currency: 'EUR' },
        idempotencyKey: 'w-1001',
      }),
    );
    assert.ok(other instanceof PayoutConflictError, String(other));
    assert.equal(other.params['idempotencyKey'], 'w-1001');
    payout.settle(first.id, 'failed', 'RECEIVER_ACCOUNT_INVALID');
    testMatch.like(await payout.get(first.id), {
      status: 'failed',
      failure: 'RECEIVER_ACCOUNT_INVALID',
    });
    await assert.rejects(payout.get('memory-404'), PayoutNotFoundError);
  });
});

describe('notifications', () => {
  test('[payment-t457] verify maps a signed notification and refuses a changed, an unsigned and an empty one', async () => {
    const payout = await opened();
    const made = await payout.create(PAYOUT);
    payout.settle(made.id, 'succeeded');
    const notification = payout.notificationOf(made.id);
    const [event] = await payout.verify(notification);
    testMatch.like(event, {
      type: 'payout.succeeded',
      payoutId: made.id,
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'W-1001',
    });
    assert.ok(event?.occurredAt instanceof Date);
    // The body as bytes, as a server hands it over.
    const bytes = new Uint8Array(Buffer.from(String(notification.body), 'utf8'));
    assert.equal((await payout.verify({ ...notification, body: bytes })).length, 1);
    const changed = String(notification.body).replace('succeeded', 'returned');
    const cases: [PayoutErrorClass, Parameters<PayoutMemory['verify']>[0]][] = [
      [PayoutSignatureError, { ...notification, body: changed }],
      [PayoutSignatureError, { headers: {}, body: notification.body }],
      [PayoutInvalidError, { ...notification, body: '' }],
    ];
    for (const [cls, given] of cases) {
      const e = await testTool.rejectionOf(payout.verify(given));
      assert.ok(e instanceof cls, String(e));
    }
    // A forged notification says nothing about the provider: the connection stays up.
    assert.equal(payout.isConnected, true);
  });
});

describe('errors', () => {
  test('[payment-t458] the library errors come out as the classes of the package; a create that may have been sent is an unknown outcome with its key', async () => {
    const payout = await fake();
    const statuses: [number, PayoutErrorClass][] = [
      [400, PayoutRejectedError],
      [401, PayoutAuthenticationError],
      [402, PayoutRejectedError],
      [403, PayoutAuthenticationError],
      [404, PayoutNotFoundError],
      [409, PayoutConflictError],
      [418, PayoutRejectedError],
      [422, PayoutRejectedError],
      [429, PayoutQuotaError],
      [504, PayoutTimeoutError],
      // The provider failed on its side after it may have paid.
      [500, PayoutOutcomeUnknownError],
      [502, PayoutOutcomeUnknownError],
      [503, PayoutOutcomeUnknownError],
    ];
    for (const [status, cls] of statuses) {
      payout.failNext(fakeLibraryError({ status }));
      const e = await testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }));
      assert.ok(e instanceof cls, `${String(status)}: ${String(e)}`);
      testMatch.like(e.params, { connection: 'fake', op: 'create', idempotencyKey: 'w-1001' });
      // Only the service reads the connection and the driver; a caller never gets them.
      assert.equal(e.toPublicJSON().params['connection'], undefined);
      assert.equal(e.toPublicJSON().params['driver'], undefined);
    }
    // A generated key is told too, so the call can be repeated with it.
    payout.failNext(fakeLibraryError({ code: 'ECONNRESET' }));
    const reset = await testTool.rejectionOf(payout.create(PAYOUT));
    assert.ok(reset instanceof PayoutOutcomeUnknownError, String(reset));
    assert.match(String(reset.params['idempotencyKey']), /^[0-9a-f-]{36}$/);
    // A read changed nothing: the provider failed or could not be reached, nothing more.
    for (const [given, cls] of [
      [{ status: 500 }, PayoutProviderError],
      [{ status: 503 }, PayoutUnavailableError],
      [{ code: 'ECONNRESET' }, PayoutUnavailableError],
      [{ code: 'ECONNREFUSED' }, PayoutUnavailableError],
    ] as const) {
      payout.failNext(fakeLibraryError(given));
      const e = await testTool.rejectionOf(payout.get('memory-1'));
      assert.ok(e instanceof cls, `${JSON.stringify(given)}: ${String(e)}`);
      assert.equal(e.params['idempotencyKey'], undefined);
    }
    // Refused before it was sent: nothing happened.
    payout.failNext(fakeLibraryError({ code: 'ECONNREFUSED' }));
    await assert.rejects(payout.create(PAYOUT), PayoutUnavailableError);
    payout.failNext(new Error('boom'));
    await assert.rejects(payout.get('memory-1'), PayoutProviderError);
    assert.equal(payout.records.length, 0);
  });

  test('[payment-t459] a call that runs out of callTimeoutMs fails with PayoutTimeoutError and its key', async () => {
    const payout = await fake(20);
    let release = (): void => undefined;
    payout.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const e = await testTool.rejectionOf(payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' }));
    assert.ok(e instanceof PayoutTimeoutError, String(e));
    testMatch.like(e.params, { connection: 'fake', op: 'create', idempotencyKey: 'w-1001' });
    release();
    await testTool.settle();
    // The provider did take it; the same key answers that payout, never a second one.
    const again = await payout.create({ ...PAYOUT, idempotencyKey: 'w-1001' });
    assert.equal(again.id, 'memory-1');
    assert.equal(payout.records.length, 1);
  });
});

/**
 * The measurements of the recorder as lines of the Prometheus text format, `name{labels} value`;
 * a histogram counts its observations as `name_count`.
 */
function render(infra: RecordingInfra): string {
  const values = new Map<string, number>();
  for (const metric of infra.metrics.values()) {
    const name = metric.kind === 'histogram' ? `${metric.spec.name}_count` : metric.spec.name;
    for (const call of metric.calls) {
      const text = Object.entries(call.labels)
        .map(([k, v]) => `${k}="${v}"`)
        .join(',');
      const key = `${name}{${text}}`;
      values.set(key, (values.get(key) ?? 0) + (call.op === 'observe' ? 1 : call.value));
    }
  }
  return [...values].map(([key, value]) => `${key} ${String(value)}`).join('\n');
}

describe('metrics', () => {
  test('[payment-t460] operations are counted by operation and outcome, never labelled by an amount, a reference or a recipient', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const payout = await opened();
    const request: PayoutCreateRequest = {
      amount: { value: 4242, currency: 'EUR' },
      recipient: { kind: 'email', value: 'secret@velo.example' },
      reference: 'secret-reference',
    };
    const made = await payout.create(request);
    await payout.get(made.id);
    await assert.rejects(payout.create({ ...request, reference: '' }));
    payout.failNext(new PayoutQuotaError({ connection: 'main', op: 'get' }));
    await assert.rejects(payout.get(made.id));
    await assert.rejects(payout.get('memory-404'));
    await payout.verify(payout.notificationOf(made.id));
    const text = render(infra);
    for (const [op, outcome] of [
      ['create', 'ok'],
      ['get', 'ok'],
      ['create', 'invalid'],
      ['get', 'quota'],
      ['get', 'not-found'],
      ['verify', 'ok'],
    ] as const) {
      const line = `payout_operations_total{connection="main",op="${op}",outcome="${outcome}"} 1`;
      assert.ok(text.includes(line), text);
    }
    assert.ok(
      text.includes(
        'payout_operation_duration_seconds_count{connection="main",op="create",outcome="ok"} 1',
      ),
    );
    assert.ok(!/secret|4242|EUR/.test(text), text);
    await payout.close();
  });
});

describe('an open that takes too long', () => {
  test('[payment-t550] it fails at its deadline, so the next call opens again; the client that opens late is closed', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const connection = FakePayout.create().configure({ eager: false }).attach();
    const host = new PayoutHost();
    await host.connect();
    const gate = Promise.withResolvers<undefined>();
    connection.openGate = gate.promise;
    await testTool.rejectionOf(connection.create(PAYOUT));
    await testTool.settle(5);
    connection.openGate = undefined;
    await connection.create(PAYOUT);
    const live = connection.native;
    gate.resolve(undefined);
    await testTool.settle(5);
    assert.equal(connection.native, live);
    testMatch.same(connection.clients, { opened: 2, closed: 1 });
    // A signal aborted before opens nothing.
    await connection.close();
    await assert.rejects(connection.connect(AbortSignal.abort()));
    assert.equal(connection.isConnected, false);
    await host.close();
  });
});
