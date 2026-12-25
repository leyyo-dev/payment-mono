import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections, testResets } from '@leyyo/core';
import { testMatch, testTool, type RecordingInfra } from '@leyyo/core/testing';
import {
  BillingAuthenticationError,
  BillingConflictError,
  BillingDeclinedError,
  BillingInvalidError,
  BillingNotFoundError,
  BillingOutcomeUnknownError,
  BillingProviderError,
  BillingQuotaError,
  BillingRejectedError,
  BillingSignatureError,
  BillingTimeoutError,
  BillingUnavailableError,
  BillingUnsupportedError,
  billingMetrics,
  billings,
  type BillingErrorClass,
  type BillingFeature,
  type BillingSubscribeRequest,
  BillingHost,
} from '@leyyo/billing';
import { BillingMemory } from '@leyyo/billing/testing';
import { FakeBilling, fakeLibraryError } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  billingMetrics.$testReset();
  billings.$testReset();
  config.$testReset();
  // Unplugs the recorder of the core contracts (healthChecks, metricFactory, drainNeeds).
  await testResets.$testRun();
});

const ORDER: BillingSubscribeRequest = {
  customerId: 'cus_1',
  items: [{ priceId: 'price_pro', quantity: 3 }],
  reference: 'S-1001',
};

const PLAN = {
  name: 'Velo Pro',
  amount: { value: 1050, currency: 'EUR' },
  interval: { unit: 'month' },
} as const;

/** A memory connection, open. */
async function opened(): Promise<BillingMemory> {
  const billing = BillingMemory.create().configure({}).attach();
  await billing.connect();
  return billing;
}

/** A fake connection with the error mapping of an HTTP driver, open. */
async function fake(callTimeoutMs?: number): Promise<FakeBilling> {
  const billing = FakeBilling.create('fake')
    .configure(callTimeoutMs === undefined ? {} : { callTimeoutMs })
    .attach();
  await billing.connect();
  return billing;
}

describe('requests', () => {
  test('[payment-t625] a first try in the future is refused, and always as expired where the provider has no keys', async () => {
    const connection = await opened();
    const subscribe = (firstTriedAt: Date): Promise<unknown> =>
      connection.subscribe({
        customerId: 'cus_1',
        items: [{ priceId: 'price_pro' }],
        reference: 'S-1001',
        idempotencyKey: 'k-1',
        firstTriedAt,
      });
    const inMin = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);
    for (const lifetime of [3_600_000, undefined]) {
      Object.assign(connection, { keyLifetimesMs: { subscribe: lifetime } });
      const wrong = await testTool.rejectionOf(subscribe(inMin(2)));
      assert.ok(wrong instanceof BillingInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'first-tried-at');
    }
    // Without keys at the provider every told repeat is refused, whatever its clock says.
    Object.assign(connection, { keyLifetimesMs: { subscribe: 0 } });
    for (const minutes of [-1, 0, 0.5, 2, 60]) {
      const e = await testTool.rejectionOf(subscribe(inMin(minutes)));
      assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'key-expired');
    }
    assert.equal(connection.records.length, 0);
  });

  test('[payment-t507] subscribe and checkout give the driver the checked request: the key, the items, a plan with its decimal amount', async () => {
    const billing = await opened();
    const made = await billing.subscribe({
      ...ORDER,
      trialDays: 14,
      coupon: 'WELCOME',
      paymentMethod: 'pm_1',
      idempotencyKey: 's-1001',
    });
    testMatch.like(made, {
      customerId: 'cus_1',
      status: 'trialing',
      reference: 'S-1001',
      items: [{ priceId: 'price_pro', quantity: 3 }],
    });
    assert.equal(made.trialEndsAt?.getTime(), made.currentPeriodEnd?.getTime());
    testMatch.same(billing.records[0]?.wire, {
      idempotencyKey: 's-1001',
      isKeyGiven: true,
      customerId: 'cus_1',
      items: [{ priceId: 'price_pro', quantity: 3 }],
      reference: 'S-1001',
      trialDays: 14,
      coupon: 'WELCOME',
      paymentMethod: 'pm_1',
    });
    const checkout = await billing.checkout({
      items: [{ plan: PLAN }],
      reference: 'S-1002',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'http://localhost:4300/back',
    });
    assert.match(checkout.url, /^https:\/\/billing\.example\//);
    // Nothing is subscribed until the customer is done.
    assert.equal(billing.records.length, 1);
    const subscribed = billing.complete(checkout.id);
    testMatch.like(subscribed, {
      status: 'active',
      items: [
        {
          name: 'Velo Pro',
          quantity: 1,
          unitAmount: { value: 1050, currency: 'EUR' },
          interval: { unit: 'month', count: 1 },
        },
      ],
    });
    const wire = billing.records[1]?.wire;
    assert.match(wire?.idempotencyKey ?? '', /^[0-9a-f-]{36}$/);
    testMatch.like(wire, {
      items: [{ plan: { amount: { decimal: '10.50', exponent: 2 } } }],
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'http://localhost:4300/back',
    });
    assert.throws(() => billing.complete(checkout.id), BillingNotFoundError);
  });

  test('[payment-t508] an invalid request never reaches the driver and names its field', async () => {
    const billing = await fake();
    const item = { priceId: 'price_pro' };
    const orders: [string, unknown][] = [
      ['customer-id', { ...ORDER, customerId: undefined }],
      ['customer-id', { ...ORDER, customerId: 'cus/1' }],
      ['customer-id', { ...ORDER, customerId: '..' }],
      ['items', { ...ORDER, items: undefined }],
      ['items', { ...ORDER, items: [] }],
      ['items', { ...ORDER, items: [null] }],
      ['items', { ...ORDER, items: [{}] }],
      ['items', { ...ORDER, items: [{ ...item, plan: PLAN }] }],
      ['items', { ...ORDER, items: [item, item] }],
      [
        'items',
        { ...ORDER, items: Array.from({ length: 21 }, (_, i) => ({ priceId: `p${String(i)}` })) },
      ],
      ['price-id', { ...ORDER, items: [{ priceId: 'a b' }] }],
      ['quantity', { ...ORDER, items: [{ ...item, quantity: 0 }] }],
      ['quantity', { ...ORDER, items: [{ ...item, quantity: 1.5 }] }],
      ['plan', { ...ORDER, items: [{ plan: null }] }],
      ['plan', { ...ORDER, items: [{ plan: { ...PLAN, name: ' ' } }] }],
      ['plan', { ...ORDER, items: [{ plan: { ...PLAN, interval: { unit: 'hour' } } }] }],
      ['plan', { ...ORDER, items: [{ plan: { ...PLAN, interval: { unit: 'day', count: 0 } } }] }],
      ['plan', { ...ORDER, items: [{ plan: { ...PLAN, amount: { value: 0, currency: 'EUR' } } }] }],
      ['plan', { ...ORDER, items: [{ plan: { ...PLAN, amount: { value: 5, currency: 'eur' } } }] }],
      ['reference', { ...ORDER, reference: '' }],
      ['reference', { ...ORDER, reference: 'x'.repeat(65) }],
      ['reference', { ...ORDER, reference: 'a\nb' }],
      ['trial-days', { ...ORDER, trialDays: 0 }],
      ['trial-days', { ...ORDER, trialDays: 731 }],
      ['coupon', { ...ORDER, coupon: '' }],
      ['payment-method', { ...ORDER, paymentMethod: 'pm?1' }],
      ['idempotency-key', { ...ORDER, idempotencyKey: 'a b' }],
    ];
    for (const [field, request] of orders) {
      const e = await testTool.rejectionOf(billing.subscribe(request as BillingSubscribeRequest));
      assert.ok(e instanceof BillingInvalidError, `${field}: ${String(e)}`);
      testMatch.like(e.params, { field, op: 'subscribe', connection: 'fake', driver: 'memory' });
      // Nothing was sent that could be repeated.
      assert.equal(e.params['idempotencyKey'], undefined);
    }
    const checkout = { items: [item], reference: 'S-1' };
    const others: [string, () => Promise<unknown>][] = [
      ['return-url', () => billing.checkout({ ...checkout, returnUrl: 'http://velo.example/' })],
      [
        'cancel-url',
        () => billing.checkout({ ...checkout, cancelUrl: 'https://a:b@velo.example' }),
      ],
      ['subscription-id', () => billing.get('a/b')],
      ['customer-id', () => billing.list('')],
      [
        'proration',
        () =>
          billing.change({
            subscriptionId: 'sub_1',
            items: [item],
            proration: 'later' as 'now',
          }),
      ],
      [
        'at',
        () => billing.cancel({ subscriptionId: 'sub_1' } as { subscriptionId: string; at: 'now' }),
      ],
      ['at', () => billing.pause({ subscriptionId: 'sub_1', at: 'soon' as 'now' })],
      ['subscription-id', () => billing.resume({ subscriptionId: '' })],
      ['limit', () => billing.invoices({ subscriptionId: 'sub_1', limit: 101 })],
      [
        'return-url',
        () => billing.portal({ customerId: 'cus_1', returnUrl: 'javascript:alert(1)' }),
      ],
      ['notification', () => billing.verify({ headers: {}, body: '' })],
    ];
    for (const [field, call] of others) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof BillingInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(billing.records.length, 0);
  });

  test('[payment-t535] recorded usage is checked, sent as plain decimal text and counted once for a key; a metered price takes no quantity', async () => {
    const billing = await fake();
    const usage = { customerId: 'cus_1', meter: 'api_calls', value: 0.1, idempotencyKey: 'job-1' };
    await billing.recordUsage(usage);
    await billing.recordUsage(usage);
    const usedAt = new Date('2026-12-24T10:00:00.000Z');
    await billing.recordUsage({ customerId: 'cus_1', meter: 'api_calls', value: 0.000001, usedAt });
    await billing.recordUsage({ customerId: 'cus_1', meter: 'api_calls', value: 1e12 });
    await billing.recordUsage({ customerId: 'cus_1', meter: 'api_calls', value: 1200 });
    await billing.recordUsage({ customerId: 'cus_1', meter: 'api_calls', value: 0.1 + 0.2 });
    assert.deepEqual(
      billing.usages.map((u) => u.value),
      ['0.1', '0.000001', '1000000000000', '1200', '0.3'],
    );
    assert.equal(billing.usages[0]?.idempotencyKey, 'job-1');
    assert.equal(billing.usages[1]?.usedAt, usedAt);
    await assert.rejects(billing.recordUsage({ ...usage, value: 2 }), BillingConflictError);
    const metered = { priceId: 'price_usage', isMetered: true };
    const made = await billing.subscribe({ ...ORDER, items: [metered] });
    assert.equal(made.items[0]?.quantity, undefined);
    const wrong: [string, () => Promise<unknown>][] = [
      ['customer-id', () => billing.recordUsage({ ...usage, customerId: '' })],
      ['meter', () => billing.recordUsage({ ...usage, meter: ' ' })],
      ...[0, -1, Number.NaN, Infinity, 1e13, 0.0000001].map(
        (value): [string, () => Promise<unknown>] => [
          'value',
          () => billing.recordUsage({ ...usage, value }),
        ],
      ),
      ['used-at', () => billing.recordUsage({ ...usage, usedAt: new Date(Number.NaN) })],
      ['idempotency-key', () => billing.recordUsage({ ...usage, idempotencyKey: 'a b' })],
      ['is-metered', () => billing.subscribe({ ...ORDER, items: [{ ...metered, quantity: 2 }] })],
    ];
    for (const [field, call] of wrong) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof BillingInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(billing.usages.length, 5);
  });

  test('[payment-t509] what the driver lacks is refused before any call: an operation, a part of a request; an operation listed without its method is a developer error', async () => {
    const billing = await fake();
    const all = billing.features;
    const second = { priceId: 'price_seat' };
    const cases: [BillingFeature, string, () => Promise<unknown>][] = [
      ['subscribe', 'subscribe', () => billing.subscribe(ORDER)],
      ['pause', 'pause', () => billing.pause({ subscriptionId: 'sub_1', at: 'now' })],
      ['portal', 'portal', () => billing.portal({ customerId: 'cus_1' })],
      ['verify', 'verify', () => billing.verify({ headers: {}, body: '{}' })],
      [
        'record-usage',
        'record-usage',
        () => billing.recordUsage({ customerId: 'cus_1', meter: 'api_calls', value: 1 }),
      ],
      [
        'metered-prices',
        'subscribe',
        () => billing.subscribe({ ...ORDER, items: [{ priceId: 'price_usage', isMetered: true }] }),
      ],
      ['trial', 'subscribe', () => billing.subscribe({ ...ORDER, trialDays: 7 })],
      ['coupon', 'subscribe', () => billing.subscribe({ ...ORDER, coupon: 'WELCOME' })],
      ['price-ids', 'subscribe', () => billing.subscribe(ORDER)],
      ['quantities', 'subscribe', () => billing.subscribe(ORDER)],
      ['inline-plans', 'subscribe', () => billing.subscribe({ ...ORDER, items: [{ plan: PLAN }] })],
      [
        'several-items',
        'subscribe',
        () => billing.subscribe({ ...ORDER, items: [...ORDER.items, second] }),
      ],
      [
        'proration',
        'change',
        () => billing.change({ subscriptionId: 'sub_1', items: [second], proration: 'now' }),
      ],
      [
        'cancel-at-period-end',
        'cancel',
        () => billing.cancel({ subscriptionId: 'sub_1', at: 'period-end' }),
      ],
      ['pause-now', 'pause', () => billing.pause({ subscriptionId: 'sub_1', at: 'now' })],
      [
        'pause-at-period-end',
        'pause',
        () => billing.pause({ subscriptionId: 'sub_1', at: 'period-end' }),
      ],
    ];
    for (const [feature, operation, call] of cases) {
      billing.features = all.filter((f) => f !== feature);
      assert.equal(billing.supports(feature), false);
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof BillingUnsupportedError, `${feature}: ${String(e)}`);
      testMatch.like(e.params, { op: feature, operation, connection: 'fake', driver: 'memory' });
      assert.equal(e.params['idempotencyKey'], undefined);
    }
    assert.equal(billing.records.length, 0);
    assert.equal(billing.isConnected, true);
    billing.features = all;
    Object.defineProperty(billing, 'createPortal', { value: undefined });
    assert.equal(
      await testTool.rejectionCodeOf(billing.portal({ customerId: 'cus_1' })),
      'leyyo.billing.missing-operation',
    );
  });
});

describe('lifecycle', () => {
  test('[payment-t510] a subscription is changed, canceled at its end, resumed, paused and canceled; a key works once; one that is over is refused', async () => {
    const billing = await opened();
    const first = await billing.subscribe({ ...ORDER, idempotencyKey: 's-1001' });
    const again = await billing.subscribe({ ...ORDER, idempotencyKey: 's-1001' });
    assert.equal(again.id, first.id);
    assert.equal(billing.records.length, 1);
    const other = await testTool.rejectionOf(
      billing.subscribe({ ...ORDER, reference: 'S-2', idempotencyKey: 's-1001' }),
    );
    assert.ok(other instanceof BillingConflictError, String(other));
    assert.equal(other.params['idempotencyKey'], 's-1001');
    const subscriptionId = first.id;
    // A price that stays keeps its quantity; one that is left out goes.
    const changed = await billing.change({
      subscriptionId,
      items: [{ priceId: 'price_pro' }, { priceId: 'price_seat' }],
      proration: 'now',
    });
    testMatch.same(changed.items, [
      { priceId: 'price_pro', quantity: 3 },
      { priceId: 'price_seat', quantity: 1 },
    ]);
    const ending = await billing.cancel({ subscriptionId, at: 'period-end' });
    assert.equal(ending.status, 'active');
    assert.equal(ending.endsAt?.getTime(), ending.currentPeriodEnd?.getTime());
    assert.equal((await billing.resume({ subscriptionId })).endsAt, undefined);
    assert.equal((await billing.pause({ subscriptionId, at: 'now' })).status, 'paused');
    assert.equal((await billing.resume({ subscriptionId })).status, 'active');
    const second = await billing.subscribe({ ...ORDER, reference: 'S-1002' });
    testMatch.same(
      (await billing.list('cus_1')).map((s) => s.id),
      [second.id, subscriptionId],
    );
    assert.equal((await billing.list('cus_2')).length, 0);
    const canceled = await billing.cancel({ subscriptionId, at: 'now' });
    assert.equal(canceled.status, 'canceled');
    assert.ok(canceled.canceledAt instanceof Date);
    const e = await testTool.rejectionOf(billing.resume({ subscriptionId }));
    assert.ok(e instanceof BillingRejectedError, String(e));
    assert.equal(e.params['reason'], 'canceled');
    await assert.rejects(billing.get('sub_404'), BillingNotFoundError);
    billing.bill(second.id, { value: 3150, currency: 'EUR' });
    billing.bill(second.id, { value: 3150, currency: 'EUR' }, false);
    testMatch.like(await billing.invoices({ subscriptionId: second.id }), [
      { status: 'failed', subscriptionId: second.id, amount: { value: 3150, currency: 'EUR' } },
      { status: 'paid' },
    ]);
    assert.equal((await billing.invoices({ subscriptionId: second.id, limit: 1 })).length, 1);
    assert.match((await billing.portal({ customerId: 'cus_1' })).url, /cus_1$/);
  });
});

describe('notifications', () => {
  test('[payment-t511] verify maps a signed notification and refuses a changed, an unsigned and an empty one', async () => {
    const billing = await opened();
    const { id } = await billing.subscribe(ORDER);
    const { id: invoiceId } = billing.bill(id, { value: 3150, currency: 'EUR' }, false);
    billing.move(id, 'past-due');
    const notification = billing.notificationOf(id, 'payment-failed');
    const [event] = await billing.verify(notification);
    testMatch.like(event, {
      kind: 'payment-failed',
      subscriptionId: id,
      customerId: 'cus_1',
      status: 'past-due',
      invoiceId,
      amount: { value: 3150, currency: 'EUR' },
      reference: 'S-1001',
    });
    assert.ok(event?.occurredAt instanceof Date);
    // The body as bytes, as a server hands it over.
    const bytes = new Uint8Array(Buffer.from(String(notification.body), 'utf8'));
    assert.equal((await billing.verify({ ...notification, body: bytes })).length, 1);
    const changed = String(notification.body).replace('past-due', 'active');
    const cases: [BillingErrorClass, Parameters<BillingMemory['verify']>[0]][] = [
      [BillingSignatureError, { ...notification, body: changed }],
      [BillingSignatureError, { headers: {}, body: notification.body }],
      [BillingInvalidError, { ...notification, body: '' }],
    ];
    for (const [cls, given] of cases) {
      const e = await testTool.rejectionOf(billing.verify(given));
      assert.ok(e instanceof cls, String(e));
    }
    // A forged notification says nothing about the provider: the connection stays up.
    assert.equal(billing.isConnected, true);
  });
});

describe('errors', () => {
  test('[payment-t512] the library errors come out as the classes of the package; a change that may have been made is an unknown outcome, with its key where the provider takes one', async () => {
    const billing = await fake();
    const statuses: [number, BillingErrorClass][] = [
      [400, BillingRejectedError],
      [401, BillingAuthenticationError],
      [402, BillingDeclinedError],
      [403, BillingAuthenticationError],
      [404, BillingNotFoundError],
      [409, BillingConflictError],
      [422, BillingRejectedError],
      [429, BillingQuotaError],
      [504, BillingTimeoutError],
      [500, BillingOutcomeUnknownError],
      [502, BillingOutcomeUnknownError],
      [503, BillingOutcomeUnknownError],
    ];
    for (const [status, cls] of statuses) {
      billing.failNext(fakeLibraryError({ status }));
      const e = await testTool.rejectionOf(
        billing.subscribe({ ...ORDER, idempotencyKey: 's-1001' }),
      );
      assert.ok(e instanceof cls, `${String(status)}: ${String(e)}`);
      testMatch.like(e.params, { connection: 'fake', op: 'subscribe', idempotencyKey: 's-1001' });
      // Only the service reads the connection and the driver; a caller never gets them.
      assert.equal(e.toPublicJSON().params['connection'], undefined);
      assert.equal(e.toPublicJSON().params['driver'], undefined);
    }
    // A generated key is told too, so the call can be repeated with it.
    billing.failNext(fakeLibraryError({ code: 'ECONNRESET' }));
    const reset = await testTool.rejectionOf(billing.subscribe(ORDER));
    assert.ok(reset instanceof BillingOutcomeUnknownError, String(reset));
    assert.match(String(reset.params['idempotencyKey']), /^[0-9a-f-]{36}$/);
    // A cancel changes something too, but carries no key.
    billing.failNext(fakeLibraryError({ status: 503 }));
    const cancel = await testTool.rejectionOf(
      billing.cancel({ subscriptionId: 'sub_1', at: 'now' }),
    );
    assert.ok(cancel instanceof BillingOutcomeUnknownError, String(cancel));
    assert.equal(cancel.params['idempotencyKey'], undefined);
    // A read changed nothing: the provider failed or could not be reached, nothing more.
    for (const [given, cls] of [
      [{ status: 500 }, BillingProviderError],
      [{ status: 503 }, BillingUnavailableError],
      [{ code: 'ECONNRESET' }, BillingUnavailableError],
      [{ code: 'ECONNREFUSED' }, BillingUnavailableError],
    ] as const) {
      billing.failNext(fakeLibraryError(given));
      const e = await testTool.rejectionOf(billing.get('sub_1'));
      assert.ok(e instanceof cls, `${JSON.stringify(given)}: ${String(e)}`);
    }
    // Refused before it was sent: nothing happened.
    billing.failNext(fakeLibraryError({ code: 'ECONNREFUSED' }));
    await assert.rejects(billing.subscribe(ORDER), BillingUnavailableError);
    billing.failNext(new Error('boom'));
    await assert.rejects(billing.get('sub_1'), BillingProviderError);
    assert.equal(billing.records.length, 0);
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

describe('limits and metrics', () => {
  test('[payment-t513] a call that runs out of callTimeoutMs fails with its key and is repeated with it; operations are counted without an id, a price or a reference', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
    const billing = await fake(20);
    let release = (): void => undefined;
    billing.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const order = { ...ORDER, reference: 'secret-reference', idempotencyKey: 's-1001' };
    const e = await testTool.rejectionOf(billing.subscribe(order));
    assert.ok(e instanceof BillingTimeoutError, String(e));
    testMatch.like(e.params, { op: 'subscribe', idempotencyKey: 's-1001' });
    release();
    await testTool.settle();
    // The provider did take it; the same key answers that subscription, never a second one.
    const { id } = await billing.subscribe(order);
    assert.equal(billing.records.length, 1);
    await billing.get(id);
    await assert.rejects(billing.subscribe({ ...order, reference: '' }));
    billing.features = billing.features.filter((f) => f !== 'portal');
    await assert.rejects(billing.portal({ customerId: 'cus_1' }));
    billing.failNext(new BillingDeclinedError({ connection: 'fake', op: 'change' }));
    await assert.rejects(
      billing.change({ subscriptionId: id, items: [{ priceId: 'secret_price' }] }),
    );
    const text = render(infra);
    for (const [op, outcome] of [
      ['subscribe', 'timeout'],
      ['subscribe', 'ok'],
      ['subscribe', 'invalid'],
      ['get', 'ok'],
      ['portal', 'unsupported'],
      ['change', 'declined'],
    ] as const) {
      const line = `billing_operations_total{connection="fake",op="${op}",outcome="${outcome}"} 1`;
      assert.ok(text.includes(line), text);
    }
    assert.ok(
      text.includes(
        'billing_operation_duration_seconds_count{connection="fake",op="get",outcome="ok"} 1',
      ),
    );
    assert.ok(!/secret|cus_1|price_/.test(text), text);
    await billing.close();
  });
});

describe('an open that takes too long', () => {
  test('[payment-t551] it fails at its deadline, so the next call opens again; the client that opens late is closed', async () => {
    config.load({ sources: [testTool.source({ CONNECTIONS_OPEN_TIMEOUT_MS: '30' })] });
    const connection = FakeBilling.create().configure({ eager: false }).attach();
    const host = new BillingHost();
    await host.connect();
    const gate = Promise.withResolvers<undefined>();
    connection.openGate = gate.promise;
    await testTool.rejectionOf(connection.subscribe(ORDER));
    await testTool.settle(5);
    connection.openGate = undefined;
    await connection.subscribe(ORDER);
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
