import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BillingInvalidError,
  BillingNotFoundError,
  BillingOutcomeUnknownError,
  BillingProviderError,
  BillingRejectedError,
  BillingSignatureError,
  BillingUnavailableError,
  billings,
} from '@leyyo/billing';
import { billingTransportCheck } from '@leyyo/payment-testing/billing';
import {
  BILLING_MOLLIE_BASE_URL,
  BILLING_MOLLIE_CONFIG,
  BillingMollie,
  BillingMollieConfig,
  type BillingMollieOptions,
} from '@leyyo/billing-mollie';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CREATED,
  errorOf,
  KEYS,
  notificationOf,
  paymentOf,
  PLAN,
  subscriptionOf,
} from './mollie-api.ts';

const api = useFakeApi((request) => answerOf(request));

afterEach(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A connection to the fake, open. */
async function connected(
  name = 'main',
  extra: Partial<BillingMollieOptions> = {},
): Promise<BillingMollie> {
  attachFetch();
  const billing = BillingMollie.named(name)
    .configure({ ...KEYS, baseUrl: api.url(), ...extra })
    .attach();
  await billing.connect();
  return billing;
}

const subscriptionId = 'cst_velo:sub_velo';
const LIST = '/v2/customers/cst_velo/subscriptions';
const ORDER = { customerId: 'cst_velo', items: [{ plan: PLAN }], reference: 'S-1001' };

describe('requests', () => {
  test('[payment-t527] subscribe sends the plan, the mandate, the start after a trial and the key; what Mollie cannot take is refused before the call', async () => {
    const billing = await connected();
    const made = await billing.subscribe({
      ...ORDER,
      trialDays: 14,
      paymentMethod: 'mdt_1',
      idempotencyKey: 's-1001',
    });
    const request = api.requests().at(-1);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, LIST);
    assert.equal(request.headers.authorization, `Bearer ${KEYS.apiKey}`);
    assert.equal(request.headers['idempotency-key'], 's-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    const { startDate, ...body } = request.body as Readonly<Record<string, unknown>>;
    const { subscribeOrder } = body['metadata'] as { subscribeOrder: string };
    assert.match(subscribeOrder, /^[\w-]{32}$/);
    testMatch.same(body, {
      amount: { currency: 'EUR', value: '10.50' },
      interval: '1 month',
      description: 'Velo Pro',
      mandateId: 'mdt_1',
      webhookUrl: KEYS.webhookUrl,
      metadata: {
        reference: 'S-1001',
        subscribeKey: createHash('sha256').update('s-1001').digest('base64url').slice(0, 32),
        subscribeOrder,
      },
    });
    const days = (Date.parse(String(startDate)) - Date.now()) / 86_400_000;
    assert.match(String(startDate), /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(days > 12.9 && days <= 14, String(days));
    testMatch.same(made, {
      id: subscriptionId,
      customerId: 'cst_velo',
      status: 'active',
      providerStatus: 'active',
      items: [
        {
          name: 'Velo Pro',
          quantity: 1,
          unitAmount: { value: 1050, currency: 'EUR' },
          interval: { unit: 'month', count: 1 },
        },
      ],
      currentPeriodEnd: new Date('2027-01-01'),
      createdAt: new Date(CREATED),
      reference: 'S-1001',
    });
    for (const [interval, text] of [
      [{ unit: 'day', count: 14 }, '14 days'],
      [{ unit: 'week' }, '1 week'],
      [{ unit: 'month', count: 12 }, '12 months'],
      [{ unit: 'year' }, '12 months'],
    ] as const) {
      await billing.subscribe({ ...ORDER, items: [{ plan: { ...PLAN, interval } }] });
      testMatch.like(api.requests().at(-1)?.body, { interval: text });
    }
    const calls = api.requests().length;
    const cases: [string, () => Promise<unknown>][] = [
      ['customer-id', () => billing.subscribe({ ...ORDER, customerId: 'cus_1' })],
      ['customer-id', () => billing.list('cus_1')],
      ['subscription-id', () => billing.get('sub_velo')],
    ];
    for (const interval of [
      { unit: 'year', count: 2 },
      { unit: 'month', count: 13 },
      { unit: 'week', count: 53 },
    ] as const) {
      cases.push([
        'plan',
        () => billing.subscribe({ ...ORDER, items: [{ plan: { ...PLAN, interval } }] }),
      ]);
    }
    for (const [field, call] of cases) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof BillingInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, calls);
  });

  test('[payment-t528] change, cancel, list and invoices use the paths of the customer; the next page is asked by its cursor, never by its address; every status is mapped', async () => {
    const billing = await connected();
    await billing.change({
      subscriptionId,
      items: [{ plan: { ...PLAN, amount: { value: 1550, currency: 'EUR' } } }],
    });
    const change = api.requests().at(-1);
    assert.equal(change?.method, 'PATCH');
    assert.equal(change.path, `${LIST}/sub_velo`);
    // Mollie takes a key on a POST only.
    assert.equal(change.headers['idempotency-key'], undefined);
    testMatch.same(change.body, {
      amount: { currency: 'EUR', value: '15.50' },
      interval: '1 month',
      description: 'Velo Pro',
    });
    const canceled = await billing.cancel({ subscriptionId, at: 'now' });
    assert.equal(api.requests().at(-1)?.method, 'DELETE');
    testMatch.like(canceled, { status: 'canceled', canceledAt: new Date(CREATED) });
    assert.equal(canceled.currentPeriodEnd, undefined);
    api.next.push({
      status: 200,
      body: {
        _embedded: { subscriptions: [subscriptionOf({ id: 'sub_2' })] },
        _links: { next: { href: 'https://evil.example/v2/x?from=sub_velo&limit=250' } },
      },
    });
    testMatch.same(
      (await billing.list('cst_velo')).map((s) => s.id),
      ['cst_velo:sub_2', subscriptionId],
    );
    assert.equal(api.requests().at(-1)?.url, `${LIST}?limit=250&from=sub_velo`);
    for (const [providerStatus, status] of [
      ['pending', 'incomplete'],
      ['suspended', 'unpaid'],
      ['completed', 'ended'],
      ['new_one', 'incomplete'],
    ] as const) {
      api.next.push({ status: 200, body: subscriptionOf({ status: providerStatus }) });
      testMatch.like(await billing.get(subscriptionId), { status, providerStatus });
    }
    api.next.push({ status: 200, body: {} });
    await assert.rejects(billing.get(subscriptionId), BillingProviderError);
    const statuses = ['open', 'pending', 'authorized', 'paid', 'failed', 'canceled', 'expired'];
    api.next.push({
      status: 200,
      body: { _embedded: { payments: statuses.map((s) => paymentOf(`tr_${s}`, s)) } },
    });
    const invoices = await billing.invoices({ subscriptionId, limit: 10 });
    assert.equal(api.requests().at(-1)?.url, `${LIST}/sub_velo/payments?limit=10`);
    testMatch.same(
      invoices.map((i) => i.status),
      ['open', 'open', 'open', 'paid', 'failed', 'void', 'void'],
    );
    testMatch.same(invoices[3], {
      id: 'tr_paid',
      subscriptionId,
      status: 'paid',
      providerStatus: 'paid',
      amount: { value: 1050, currency: 'EUR' },
      createdAt: new Date(CREATED),
      paidAt: new Date(CREATED),
    });
  });
});

describe('notifications and errors', () => {
  test('[payment-t529] verify reads the payment and its subscription back and maps them; a made-up one, a missing key and an address in the clear are refused', async () => {
    const billing = await connected();
    const [event] = await billing.verify(notificationOf('tr_paid'));
    testMatch.like(event, {
      type: 'payment.updated',
      kind: 'invoice-paid',
      subscriptionId,
      customerId: 'cst_velo',
      status: 'active',
      invoiceId: 'tr_paid',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'S-1001',
    });
    // The last try failed and Mollie canceled the subscription.
    api.next.push(
      { status: 200, body: paymentOf('tr_1', 'failed') },
      { status: 200, body: subscriptionOf({ status: 'canceled' }) },
    );
    const [failed] = await billing.verify(notificationOf('tr_1'));
    testMatch.like(failed, { kind: 'payment-failed', status: 'canceled', invoiceId: 'tr_1' });
    api.next.push({ status: 200, body: paymentOf('tr_1', 'open') });
    const [open] = await billing.verify(notificationOf('tr_1'));
    assert.equal(open?.kind, undefined);
    assert.equal(open?.subscriptionId, subscriptionId);
    api.next.push({ status: 200, body: paymentOf('tr_1', 'paid', { subscriptionId: undefined }) });
    testMatch.same(await billing.verify(notificationOf('tr_1')), [{ type: 'payment.updated' }]);
    for (const body of ['id=tr_unknown', 'id=sub_velo', 'id=tr_paid&x=1', '{"id":"tr_paid"}']) {
      await assert.rejects(billing.verify({ headers: {}, body }), BillingSignatureError);
    }
    // Mollie not reached is no forgery: the sender tries again.
    api.next.push(errorOf(503));
    await assert.rejects(billing.verify(notificationOf('tr_paid')), BillingUnavailableError);

    await assert.rejects(billing.get('cst_velo:sub_unknown'), BillingNotFoundError);
    api.next.push(errorOf(422));
    await assert.rejects(billing.cancel({ subscriptionId, at: 'now' }), BillingRejectedError);
    api.next.push(errorOf(500));
    const unknown = await testTool.rejectionOf(
      billing.change({ subscriptionId, items: ORDER.items }),
    );
    assert.ok(unknown instanceof BillingOutcomeUnknownError, String(unknown));
    assert.equal(unknown.params['idempotencyKey'], undefined);
    assert.equal(
      await testTool.rejectionCodeOf(connected('wrong', { apiKey: 'velo' })),
      'leyyo.billing.mollie.missing-key',
    );
    assert.equal(BILLING_MOLLIE_CONFIG, 'leyyo.billing.mollie.BillingMollieConfig');
    assert.equal(BILLING_MOLLIE_BASE_URL, 'https://api.mollie.com');
    assert.equal(typeof BillingMollieConfig, 'function');
    const accepted = billingTransportCheck({
      kind: 'mollie',
      attach: (name, address, insecure) =>
        BillingMollie.named(name)
          .configure({ ...KEYS, baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});

describe('a subscribe asked again after Mollie forgot its key', () => {
  test('[payment-t618] the subscription of the key is answered, never made twice', async () => {
    const billing = await connected();
    const subscribeKey = createHash('sha256').update('s-1001').digest('base64url').slice(0, 32);
    const own = { ...ORDER, idempotencyKey: 's-1001' };
    const posts = (from: number): number =>
      api
        .requests()
        .slice(from)
        .filter((r) => r.method === 'POST').length;
    const list = (metadata: unknown): { status: number; body: object } => ({
      status: 200,
      body: {
        _embedded: { subscriptions: [{ ...subscriptionOf(), id: 'sub_first', metadata }] },
      },
    });
    const before = api.requests().length;
    api.next.push(list({ reference: 'S-1001', subscribeKey }));
    testMatch.like(await billing.subscribe(own), {
      id: 'cst_velo:sub_first',
      reference: 'S-1001',
    });
    assert.equal(posts(before), 0);
    for (const metadata of [{ reference: 'S-1001' }, null, 'text']) {
      api.next.push(list(metadata));
      await billing.subscribe(own);
    }
    assert.equal(posts(before), 3);
    testMatch.like(api.requests().at(-1)?.body, { metadata: { subscribeKey } });
    api.next.push(list(null), errorOf(400), list(null));
    const e = await testTool.rejectionOf(billing.subscribe(own));
    assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'unknown-key', idempotencyKey: 's-1001' });
  });

  test('[payment-t634] the key of a subscription to another plan, or a list too long to read, makes none', async () => {
    const billing = await connected();
    const subscribeKey = createHash('sha256').update('s-1001').digest('base64url').slice(0, 32);
    const page = (extra: object, next?: string): { status: number; body: object } => ({
      status: 200,
      body: {
        _embedded: { subscriptions: [{ ...subscriptionOf(), ...extra }] },
        _links: { next: next === undefined ? null : { href: next } },
      },
    });
    const own = { ...ORDER, idempotencyKey: 's-1001' };
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const before = api.requests().length;
    const metadata = { subscribeKey };
    // A year is 12 months at Mollie.
    api.next.push(page({ metadata, interval: '12 months' }));
    const yearly = { plan: { ...PLAN, interval: { unit: 'year' } } } as const;
    testMatch.like(await billing.subscribe({ ...own, items: [yearly] }), { status: 'active' });
    for (const extra of [
      { interval: '12 months' },
      { amount: { currency: 'EUR', value: '20.00' } },
      { amount: { currency: 'USD', value: '10.50' } },
    ]) {
      api.next.push(page({ metadata, ...extra }));
      await unknown(billing.subscribe(own));
    }
    const more = page({}, 'https://api.mollie.com/v2/subscriptions?from=sub_9');
    api.next.push(...Array.from({ length: 4 }, () => more));
    await unknown(billing.subscribe(own));
    assert.equal(api.next.length, 0);
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
  });

  test('[payment-t636] a subscribe asked again after a change of the plan is answered; what it asked for first is compared, not the plan of today', async () => {
    const billing = await connected();
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const own = { ...ORDER, idempotencyKey: 's-1001', trialDays: 14 };
    const none = { status: 200, body: { _embedded: { subscriptions: [] } } };
    api.next.push(none);
    await billing.subscribe(own);
    const { metadata } = api.requests().at(-1)?.body as { metadata: object };
    const larger = { plan: { ...PLAN, amount: { value: 2000, currency: 'EUR' } } };
    await billing.change({ subscriptionId, items: [larger] });
    const change = api.requests().at(-1);
    assert.equal(change?.method, 'PATCH');
    assert.ok(!('metadata' in (change.body as object)));
    const before = api.requests().length;
    const changed = {
      status: 200,
      body: {
        _embedded: {
          subscriptions: [
            { ...subscriptionOf(), metadata, amount: { currency: 'EUR', value: '20.00' } },
          ],
        },
      },
    };
    api.next.push(changed);
    testMatch.like(await billing.subscribe(own), { id: subscriptionId, status: 'active' });
    for (const other of [
      { items: [larger] },
      { trialDays: 30 },
      { trialDays: undefined },
      { items: [{ plan: { ...PLAN, interval: { unit: 'year' } } }] },
    ] as const) {
      api.next.push(changed);
      await unknown(billing.subscribe({ ...own, ...other }));
    }
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
  });
});
