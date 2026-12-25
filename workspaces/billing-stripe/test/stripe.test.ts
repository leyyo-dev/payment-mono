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
import { HttpClientNetworkError } from '@leyyo/http';
import { billingTransportCheck } from '@leyyo/payment-testing/billing';
import {
  BILLING_STRIPE_API_VERSION,
  BILLING_STRIPE_BASE_URL,
  BILLING_STRIPE_CONFIG,
  BillingStripe,
  BillingStripeConfig,
  type BillingStripeOptions,
} from '@leyyo/billing-stripe';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  END,
  errorOf,
  formOf,
  invoiceOf,
  itemOf,
  KEYS,
  notificationOf,
  START,
  SUBSCRIPTION,
  subscriptionOf,
} from './stripe-api.ts';

const api = useFakeApi((request) => answerOf(request));

afterEach(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A connection to the fake, open. */
async function connected(
  name = 'main',
  extra: Partial<BillingStripeOptions> = {},
): Promise<BillingStripe> {
  attachFetch();
  const billing = BillingStripe.named(name)
    .configure({ ...KEYS, baseUrl: api.url(), ...extra })
    .attach();
  await billing.connect();
  return billing;
}

/** The fake answers the next request with this subscription. */
function next(extra: Readonly<Record<string, unknown>>): void {
  api.next.push({ status: 200, body: subscriptionOf(extra) });
}

const subscriptionId = SUBSCRIPTION;
const PATH = `/v1/subscriptions/${SUBSCRIPTION}`;

describe('requests', () => {
  test('[payment-t536] usage is a meter event with the key as its identifier; a metered price goes into a checkout without a quantity', async () => {
    const billing = await connected();
    api.next.push({ status: 200, body: { object: 'billing.meter_event' } });
    await billing.recordUsage({
      customerId: 'cus_velo',
      meter: 'velo_api_calls',
      value: 12.5,
      usedAt: new Date(START * 1000 + 900),
      idempotencyKey: 'job-1',
    });
    const request = api.requests().at(-1);
    assert.equal(request?.path, '/v1/billing/meter_events');
    assert.equal(request.headers['idempotency-key'], 'job-1');
    testMatch.same(formOf(request), {
      event_name: 'velo_api_calls',
      'payload[stripe_customer_id]': 'cus_velo',
      'payload[value]': '12.5',
      identifier: 'job-1',
      timestamp: String(START),
    });
    await billing.checkout({
      items: [{ priceId: 'price_pro' }, { priceId: 'price_usage', isMetered: true }],
      reference: 'S-1001',
      returnUrl: 'https://velo.example/done',
    });
    const form = formOf(api.requests().at(-1)) as Record<string, string>;
    assert.equal(form['line_items[0][quantity]'], '1');
    assert.equal(form['line_items[1][price]'], 'price_usage');
    assert.equal('line_items[1][quantity]' in form, false);
  });

  test('[payment-t521] subscribe, checkout, list, invoices and portal send the forms of Stripe, with the key and the pinned version, and map the answers', async () => {
    const billing = await connected();
    const made = await billing.subscribe({
      customerId: 'cus_velo',
      items: [{ priceId: 'price_pro', quantity: 3 }, { priceId: 'price_usage' }],
      reference: 'S-1001',
      trialDays: 14,
      coupon: 'WELCOME',
      paymentMethod: 'pm_1',
      idempotencyKey: 's-1001',
    });
    const request = api.requests().at(-1);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v1/subscriptions');
    assert.equal(request.headers.authorization, `Bearer ${KEYS.secretKey}`);
    assert.equal(request.headers['idempotency-key'], 's-1001');
    assert.equal(request.headers['stripe-version'], BILLING_STRIPE_API_VERSION);
    assert.equal(request.headers['correlation-id'], undefined);
    const form = formOf(request);
    assert.match(String(form['metadata[subscribe_order]']), /^[\w-]{32}$/);
    testMatch.same(form, {
      customer: 'cus_velo',
      'items[0][price]': 'price_pro',
      'items[0][quantity]': '3',
      // Without a quantity: a price billed by its usage takes none.
      'items[1][price]': 'price_usage',
      default_payment_method: 'pm_1',
      trial_period_days: '14',
      'discounts[0][coupon]': 'WELCOME',
      'metadata[reference]': 'S-1001',
      'metadata[subscribe_key]': createHash('sha256')
        .update('s-1001')
        .digest('base64url')
        .slice(0, 32),
      'metadata[subscribe_order]': form['metadata[subscribe_order]'],
      'expand[0]': 'latest_invoice',
    });
    testMatch.same(made, {
      id: SUBSCRIPTION,
      customerId: 'cus_velo',
      status: 'active',
      providerStatus: 'active',
      items: [
        {
          priceId: 'price_pro',
          quantity: 3,
          unitAmount: { value: 1050, currency: 'EUR' },
          interval: { unit: 'month', count: 1 },
        },
      ],
      currentPeriodStart: new Date(START * 1000),
      currentPeriodEnd: new Date(END * 1000),
      createdAt: new Date(START * 1000),
      reference: 'S-1001',
    });
    const order = { items: [{ priceId: 'price_pro' }], reference: 'S-1001' };
    const checkout = await billing.checkout({
      ...order,
      customerId: 'cus_velo',
      trialDays: 7,
      coupon: 'promo_1',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/back',
    });
    testMatch.same(formOf(api.requests().at(-1)), {
      mode: 'subscription',
      customer: 'cus_velo',
      success_url: 'https://velo.example/done',
      cancel_url: 'https://velo.example/back',
      client_reference_id: 'S-1001',
      'line_items[0][price]': 'price_pro',
      'line_items[0][quantity]': '1',
      'discounts[0][promotion_code]': 'promo_1',
      'metadata[reference]': 'S-1001',
      'subscription_data[trial_period_days]': '7',
      'subscription_data[metadata][reference]': 'S-1001',
    });
    testMatch.same(checkout, {
      id: 'cs_1',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
      expiresAt: new Date(END * 1000),
    });
    const calls = api.requests().length;
    const e = await testTool.rejectionOf(billing.checkout(order));
    assert.ok(e instanceof BillingInvalidError, String(e));
    assert.equal(e.params['field'], 'return-url');
    assert.equal(api.requests().length, calls);
    // Every page of the list, after the last id.
    api.next.push({
      status: 200,
      body: { data: [subscriptionOf({ id: 'sub_2' })], has_more: true },
    });
    testMatch.same(
      (await billing.list('cus_velo')).map((s) => s.id),
      ['sub_2', SUBSCRIPTION],
    );
    const query = api.requests().at(-1)?.query ?? [];
    testMatch.same(Object.fromEntries(query), {
      customer: 'cus_velo',
      status: 'all',
      limit: '100',
      'expand[]': 'data.latest_invoice',
      starting_after: 'sub_2',
    });
    testMatch.same(await billing.invoices({ subscriptionId, limit: 5 }), [
      {
        id: 'in_1',
        number: 'VELO-0001',
        subscriptionId: SUBSCRIPTION,
        status: 'paid',
        providerStatus: 'paid',
        amount: { value: 3150, currency: 'EUR' },
        createdAt: new Date(START * 1000),
        paidAt: new Date((START + 5) * 1000),
        url: 'https://invoice.stripe.com/i/in_1',
        pdfUrl: 'https://pay.stripe.com/invoice/in_1/pdf',
      },
    ]);
    testMatch.same(
      await billing.portal({ customerId: 'cus_velo', returnUrl: 'https://velo.example/' }),
      { url: 'https://billing.stripe.com/p/session/1' },
    );
    testMatch.same(formOf(api.requests().at(-1)), {
      customer: 'cus_velo',
      return_url: 'https://velo.example/',
    });
  });

  test('[payment-t522] change sends only the items that differ, cancel, pause and resume what the state needs; statuses, periods and the page to pay are mapped', async () => {
    const billing = await connected();
    // pro stays with a new quantity, seat is swapped for team, old goes.
    next({
      items: {
        data: [
          itemOf('si_1', 'price_pro', 3),
          itemOf('si_2', 'price_seat', 1),
          itemOf('si_3', 'price_old', 1),
        ],
      },
    });
    await billing.change({
      subscriptionId,
      items: [{ priceId: 'price_pro', quantity: 5 }, { priceId: 'price_team' }],
      proration: 'now',
      idempotencyKey: 'c-1',
    });
    let request = api.requests().at(-1);
    assert.equal(request?.path, PATH);
    assert.equal(request.headers['idempotency-key'], 'c-1');
    testMatch.same(formOf(request), {
      'items[0][id]': 'si_1',
      'items[0][quantity]': '5',
      'items[1][id]': 'si_2',
      'items[1][price]': 'price_team',
      'items[2][id]': 'si_3',
      'items[2][deleted]': 'true',
      proration_behavior: 'always_invoice',
      'expand[0]': 'latest_invoice',
    });
    // Nothing differs: the subscription is read, not changed.
    const before = api.requests().length;
    await billing.change({ subscriptionId, items: [{ priceId: 'price_pro' }] });
    assert.equal(api.requests().length, before + 1);
    assert.equal(api.requests().at(-1)?.method, 'GET');
    await billing.change({
      subscriptionId,
      items: [{ priceId: 'price_pro' }, { priceId: 'price_seat', quantity: 2 }],
    });
    testMatch.same(formOf(api.requests().at(-1)), {
      'items[0][price]': 'price_seat',
      'items[0][quantity]': '2',
      proration_behavior: 'create_prorations',
      'expand[0]': 'latest_invoice',
    });

    next({ cancel_at_period_end: true });
    const ending = await billing.cancel({ subscriptionId, at: 'period-end' });
    assert.equal(formOf(api.requests().at(-1))['cancel_at_period_end'], 'true');
    testMatch.like(ending, { status: 'active', endsAt: new Date(END * 1000) });
    const canceled = await billing.cancel({ subscriptionId, at: 'now' });
    assert.equal(api.requests().at(-1)?.method, 'DELETE');
    testMatch.like(canceled, { status: 'canceled', canceledAt: new Date(END * 1000) });
    await billing.pause({ subscriptionId, at: 'now' });
    request = api.requests().at(-1);
    assert.equal(request?.path, `${PATH}/pause`);
    assert.equal(formOf(request)['type'], 'subscription');

    next({ status: 'paused' });
    await billing.resume({ subscriptionId, idempotencyKey: 'r-1' });
    request = api.requests().at(-1);
    assert.equal(request?.path, `${PATH}/resume`);
    assert.equal(request.headers['idempotency-key'], 'r-1');
    assert.equal(formOf(request)['payment_behavior'], 'resume_on_payment_success');
    next({ cancel_at_period_end: true, cancel_at: END });
    await billing.resume({ subscriptionId });
    assert.equal(formOf(api.requests().at(-1))['cancel_at_period_end'], 'false');
    await billing.resume({ subscriptionId });
    assert.equal(api.requests().at(-1)?.method, 'GET');
    for (const [extra, reason] of [
      [{ status: 'canceled' }, 'canceled'],
      [{ status: 'incomplete_expired' }, 'incomplete_expired'],
      [{ cancel_at: END }, 'cancel-at'],
    ] as const) {
      next(extra);
      const e = await testTool.rejectionOf(billing.resume({ subscriptionId }));
      assert.ok(e instanceof BillingRejectedError, String(e));
      assert.equal(e.params['reason'], reason);
    }

    const paymentUrl = 'https://invoice.stripe.com/i/in_1';
    for (const [providerStatus, status, page] of [
      ['incomplete', 'incomplete', paymentUrl],
      ['incomplete_expired', 'ended', undefined],
      ['trialing', 'trialing', undefined],
      ['past_due', 'past-due', paymentUrl],
      ['unpaid', 'unpaid', paymentUrl],
      ['paused', 'paused', undefined],
      ['new_one', 'incomplete', paymentUrl],
    ] as const) {
      next({ status: providerStatus });
      const read = await billing.get(subscriptionId);
      testMatch.like(read, { status, providerStatus });
      assert.equal(read.paymentUrl, page, providerStatus);
    }
    api.next.push({ status: 200, body: {} });
    await assert.rejects(billing.get(subscriptionId), BillingProviderError);
  });
});

describe('notifications and errors', () => {
  test('[payment-t523] verify maps the events of a subscription and of its invoices; a forged one, a missing secret or key and an address in the clear are refused', async () => {
    const billing = await connected();
    const calls = api.requests().length;
    for (const [type, kind] of [
      ['customer.subscription.created', 'created'],
      ['customer.subscription.updated', 'changed'],
      ['customer.subscription.paused', 'changed'],
      ['customer.subscription.resumed', 'changed'],
      ['customer.subscription.trial_will_end', 'trial-ending'],
      ['customer.subscription.deleted', 'canceled'],
    ] as const) {
      const [event] = await billing.verify(notificationOf(type));
      testMatch.like(event, {
        id: 'evt_1',
        type,
        kind,
        subscriptionId: SUBSCRIPTION,
        customerId: 'cus_velo',
        status: 'active',
        reference: 'S-1001',
        occurredAt: new Date(START * 1000),
      });
      assert.equal(event?.subscription?.items.length, 1);
    }
    for (const [type, kind] of [
      ['invoice.paid', 'invoice-paid'],
      ['invoice.payment_failed', 'payment-failed'],
    ] as const) {
      testMatch.same(await billing.verify(notificationOf(type, invoiceOf())), [
        {
          id: 'evt_1',
          type,
          occurredAt: new Date(START * 1000),
          kind,
          subscriptionId: SUBSCRIPTION,
          customerId: 'cus_velo',
          invoiceId: 'in_1',
          amount: { value: 3150, currency: 'EUR' },
          reference: 'S-1001',
        },
      ]);
    }
    // An invoice without a subscription and any other event keep their type only.
    for (const given of [
      notificationOf('invoice.paid', invoiceOf({ parent: null })),
      notificationOf('charge.refunded', { id: 'ch_1' }),
    ]) {
      const [event] = await billing.verify(given);
      testMatch.same(Object.keys(event ?? {}).sort(), ['id', 'occurredAt', 'type']);
    }
    for (const given of [
      { headers: {}, body: '{}' },
      notificationOf('invoice.paid', invoiceOf(), 'whsec_other'),
    ]) {
      await assert.rejects(billing.verify(given), BillingSignatureError);
    }
    // Verified here, without a call to Stripe.
    assert.equal(api.requests().length, calls);
    const none = await connected('none', { webhookSecret: undefined });
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf('invoice.paid'))),
      'leyyo.billing.stripe.missing-webhook-secret',
    );
    await assert.rejects(billing.get('sub_unknown'), BillingNotFoundError);
    api.next.push(errorOf(400, 'invalid_request_error', 'parameter_missing'));
    const rejected = await testTool.rejectionOf(billing.get(subscriptionId));
    assert.ok(rejected instanceof BillingRejectedError, String(rejected));
    assert.equal(rejected.params['reason'], 'parameter_missing');
    assert.equal(
      await testTool.rejectionCodeOf(connected('wrong', { secretKey: 'pk_test_velo' })),
      'leyyo.billing.stripe.missing-key',
    );
    assert.equal(BILLING_STRIPE_CONFIG, 'leyyo.billing.stripe.BillingStripeConfig');
    assert.equal(BILLING_STRIPE_BASE_URL, 'https://api.stripe.com');
    assert.equal(typeof BillingStripeConfig, 'function');
    const accepted = billingTransportCheck({
      kind: 'stripe',
      attach: (name, address, insecure) =>
        BillingStripe.named(name)
          .configure({ ...KEYS, baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });

  test('[payment-t572] a subscription that may have been made is never told as failed or not sent', async () => {
    const billing = await connected();
    const order = {
      customerId: 'cus_velo',
      reference: 'V-1001',
      items: [{ priceId: 'price_velo' }],
      idempotencyKey: 's-9',
    };
    api.next.push(
      // None of the key yet.
      { status: 200, body: { data: [], has_more: false } },
      { status: 200, body: '<html></html>', headers: { 'content-type': 'text/html' } },
    );
    const page = await testTool.rejectionOf(billing.subscribe(order));
    assert.ok(page instanceof BillingOutcomeUnknownError, String(page));
    assert.equal(page.params['idempotencyKey'], 's-9');
    const broken = (code?: string): HttpClientNetworkError =>
      HttpClientNetworkError.from(Object.assign(new Error('fetch failed'), { code }), {
        method: 'POST',
        url: 'https://api.velo.example',
      });
    for (const code of ['HPE_INVALID_CONSTANT', undefined]) {
      assert.ok(billing.mapError(broken(code), 'subscribe') instanceof BillingOutcomeUnknownError);
      assert.ok(billing.mapError(broken(code), 'get') instanceof BillingUnavailableError);
    }
    assert.ok(
      billing.mapError(broken('ENOTFOUND'), 'subscribe') instanceof BillingUnavailableError,
    );
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t594] a change or a resume whose first read fails is told as that read, never as an unknown outcome', async () => {
    const billing = await connected();
    for (const change of [
      () => billing.change({ subscriptionId: 'sub_1', items: [{ priceId: 'price_pro' }] }),
      () => billing.resume({ subscriptionId: 'sub_1' }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof BillingUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a subscribe asked again after Stripe forgot its key', () => {
  test('[payment-t619] the subscription of the key is answered, never made twice', async () => {
    const billing = await connected();
    const key = createHash('sha256').update('s-1001').digest('base64url').slice(0, 32);
    const own = {
      customerId: 'cus_velo',
      items: [{ priceId: 'price_pro', quantity: 3 }],
      reference: 'S-1001',
      idempotencyKey: 's-1001',
    };
    const posts = (from: number): number =>
      api
        .requests()
        .slice(from)
        .filter((r) => r.method === 'POST').length;
    const list = (metadata: object, hasMore = false): { status: number; body: object } => ({
      status: 200,
      body: { data: [subscriptionOf({ id: 'sub_first', metadata })], has_more: hasMore },
    });
    const before = api.requests().length;
    // Also on a later page.
    api.next.push(list({}, true), list({ subscribe_key: key }));
    testMatch.like(await billing.subscribe(own), { id: 'sub_first' });
    assert.equal(posts(before), 0);
    api.next.push(list({ reference: 'S-1001' }));
    await billing.subscribe(own);
    const sent = api.requests().at(-1);
    assert.equal(posts(before), 1);
    assert.ok(sent !== undefined);
    assert.equal(formOf(sent)['metadata[subscribe_key]'], key);
    // Usage older than Stripe keeps its identifier is not sent.
    const usage = { customerId: 'cus_velo', meter: 'calls', value: 1, idempotencyKey: 'u-1' };
    const e = await testTool.rejectionOf(
      billing.recordUsage({ ...usage, firstTriedAt: new Date(Date.now() - 25 * 3_600_000) }),
    );
    assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'key-expired');
    assert.equal(posts(before), 1);
  });

  test('[payment-t635] the key of a subscription to other items, or a list too long to read, makes none', async () => {
    const billing = await connected();
    const subscribe_key = createHash('sha256').update('s-1001').digest('base64url').slice(0, 32);
    const page = (metadata: object, hasMore = false): { status: number; body: object } => ({
      status: 200,
      body: { data: [subscriptionOf({ metadata })], has_more: hasMore },
    });
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const before = api.requests().length;
    const pro = { priceId: 'price_pro', quantity: 3 };
    const subscribe = (...items: { priceId: string; quantity?: number }[]): Promise<unknown> =>
      billing.subscribe({
        customerId: 'cus_velo',
        items,
        reference: 'S-1001',
        idempotencyKey: 's-1001',
      });
    api.next.push(page({ subscribe_key }));
    testMatch.like(await subscribe(pro), { status: 'active' });
    for (const items of [
      [{ priceId: 'price_pro' }],
      [{ ...pro, priceId: 'price_max' }],
      [pro, { priceId: 'price_seat' }],
    ]) {
      api.next.push(page({ subscribe_key }));
      await unknown(subscribe(...items));
    }
    api.next.push(...Array.from({ length: 10 }, () => page({}, true)));
    await unknown(subscribe(pro));
    assert.equal(api.next.length, 0);
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
  });

  test('[payment-t637] a subscribe asked again after a change of the items is answered; what it asked for first is compared, with the trial and the coupon', async () => {
    const billing = await connected();
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof BillingOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const items = Array.from({ length: 20 }, (_, index) => ({
      priceId: `price_of_a_long_name_${String(index)}`,
      quantity: index + 1,
    }));
    const own = {
      customerId: 'cus_velo',
      items,
      reference: 'S-1001',
      idempotencyKey: 's-1001',
      trialDays: 14,
      coupon: 'WELCOME',
    };
    api.next.push({ status: 200, body: { data: [], has_more: false } });
    await billing.subscribe(own);
    const sent = api.requests().at(-1);
    assert.ok(sent !== undefined);
    const metadata = Object.fromEntries(
      Object.entries(formOf(sent)).flatMap(([name, value]) => {
        const key = /^metadata\[(.+)\]$/u.exec(name)?.[1];
        return key === undefined ? [] : [[key, value]];
      }),
    );
    // The limit of Stripe for a value.
    assert.ok(Object.values(metadata).every((v) => v.length <= 500));
    const before = api.requests().length;
    // Its items are others today: `price_pro`, 3 times.
    const changed = {
      status: 200,
      body: { data: [subscriptionOf({ metadata })], has_more: false },
    };
    for (const order of [items, [...items].reverse()]) {
      api.next.push(changed);
      testMatch.like(await billing.subscribe({ ...own, items: order }), { status: 'active' });
    }
    for (const other of [
      { items: [{ priceId: 'price_pro', quantity: 3 }] },
      { items: items.slice(1) },
      { trialDays: 30 },
      { trialDays: undefined },
      { coupon: 'OTHER' },
      { coupon: undefined },
    ]) {
      api.next.push(changed);
      await unknown(billing.subscribe({ ...own, ...other }));
    }
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
    await billing.change({
      subscriptionId: String(subscriptionOf()['id']),
      items: [{ priceId: 'price_pro', quantity: 5 }],
    });
    const change = api.requests().at(-1);
    assert.ok(change?.method === 'POST');
    assert.ok(Object.keys(formOf(change)).every((name) => !name.startsWith('metadata')));
  });
});
