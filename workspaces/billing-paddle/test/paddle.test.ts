import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BillingInvalidError,
  BillingNotFoundError,
  BillingOutcomeUnknownError,
  BillingProviderError,
  BillingRejectedError,
  BillingSignatureError,
  billings,
  BillingUnavailableError,
} from '@leyyo/billing';
import { billingTransportCheck } from '@leyyo/payment-testing/billing';
import {
  BILLING_PADDLE_API_VERSION,
  BILLING_PADDLE_BASE_URL,
  BILLING_PADDLE_CONFIG,
  BILLING_PADDLE_SANDBOX_URL,
  BillingPaddle,
  BillingPaddleConfig,
  type BillingPaddleOptions,
} from '@leyyo/billing-paddle';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  END,
  errorOf,
  KEYS,
  notificationOf,
  START,
  SUBSCRIPTION,
  subscriptionOf,
  transactionOf,
} from './paddle-api.ts';

const api = useFakeApi((request) => answerOf(request));

afterEach(() => {
  billings.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A connection to the fake, open. */
async function connected(
  name = 'main',
  extra: Partial<BillingPaddleOptions> = {},
): Promise<BillingPaddle> {
  attachFetch();
  const billing = BillingPaddle.named(name)
    .configure({ ...KEYS, baseUrl: api.url(), ...extra })
    .attach();
  await billing.connect();
  return billing;
}

/** The fake answers the next request with this subscription. */
function next(extra: Readonly<Record<string, unknown>>): void {
  api.next.push({ status: 200, body: { data: subscriptionOf(extra) } });
}

const subscriptionId = SUBSCRIPTION;
const PATH = `/subscriptions/${SUBSCRIPTION}`;
const MANY = { pagination: { has_more: true } };

describe('requests', () => {
  test('[payment-t524] checkout, list, invoices and portal send the bodies of Paddle and map the answers; pages to come back to are refused', async () => {
    const billing = await connected('main', { checkoutUrl: 'https://velo.example/pay' });
    const order = { items: [{ priceId: 'pri_pro' }], reference: 'S-1001' };
    const checkout = await billing.checkout({
      items: [{ priceId: 'pri_pro', quantity: 3 }, { priceId: 'pri_seat' }],
      reference: 'S-1001',
      customerId: 'ctm_velo',
      coupon: 'dsc_1',
    });
    const request = api.requests().at(-1);
    assert.equal(request?.path, '/transactions');
    assert.equal(request.headers.authorization, `Bearer ${KEYS.apiKey}`);
    assert.equal(request.headers['paddle-version'], BILLING_PADDLE_API_VERSION);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      items: [
        { price_id: 'pri_pro', quantity: 3 },
        { price_id: 'pri_seat', quantity: 1 },
      ],
      customer_id: 'ctm_velo',
      discount_id: 'dsc_1',
      collection_mode: 'automatic',
      custom_data: { reference: 'S-1001' },
      checkout: { url: 'https://velo.example/pay' },
    });
    testMatch.same(checkout, { id: 'txn_1', url: 'https://velo.example/pay?_ptxn=txn_1' });
    const calls = api.requests().length;
    const url = 'https://velo.example/';
    for (const [field, call] of [
      ['return-url', () => billing.checkout({ ...order, returnUrl: url })],
      ['cancel-url', () => billing.checkout({ ...order, cancelUrl: url })],
      ['return-url', () => billing.portal({ customerId: 'ctm_velo', returnUrl: url })],
    ] as const) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof BillingInvalidError, String(e));
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, calls);
    api.next.push({ status: 201, body: { data: transactionOf({ checkout: { url: null } }) } });
    const noUrl = await testTool.rejectionOf(billing.checkout(order));
    assert.ok(noUrl instanceof BillingOutcomeUnknownError, String(noUrl));
    assert.equal(noUrl.params['reason'], 'no-checkout-url');

    api.next.push({ status: 200, body: { data: [subscriptionOf({ id: 'sub_2' })], meta: MANY } });
    testMatch.same(
      (await billing.list('ctm_velo')).map((s) => s.id),
      ['sub_2', SUBSCRIPTION],
    );
    const queryOf = (): Record<string, string> =>
      Object.fromEntries(api.requests().at(-1)?.query ?? []);
    testMatch.same(queryOf(), { customer_id: 'ctm_velo', per_page: '200', after: 'sub_2' });
    // More than a page of 30: the rest is asked after the last id.
    const page = Array.from({ length: 30 }, (_, i) => transactionOf({ id: `txn_${String(i)}` }));
    api.next.push({ status: 200, body: { data: page, meta: MANY } });
    const invoices = await billing.invoices({ subscriptionId, limit: 31 });
    assert.equal(invoices.length, 31);
    testMatch.same(queryOf(), { subscription_id: SUBSCRIPTION, per_page: '1', after: 'txn_29' });
    testMatch.same(invoices.at(-1), {
      id: 'txn_1',
      number: '325-10566',
      subscriptionId: SUBSCRIPTION,
      status: 'paid',
      providerStatus: 'completed',
      amount: { value: 3150, currency: 'EUR' },
      createdAt: new Date(START),
    });
    for (const [providerStatus, status] of [
      ['draft', 'draft'],
      ['ready', 'open'],
      ['billed', 'open'],
      ['paid', 'paid'],
      ['past_due', 'failed'],
      ['canceled', 'void'],
    ] as const) {
      api.next.push({ status: 200, body: { data: [transactionOf({ status: providerStatus })] } });
      testMatch.like(await billing.invoices({ subscriptionId }), [{ status, providerStatus }]);
    }
    testMatch.same(await billing.portal({ customerId: 'ctm_velo' }), {
      url: 'https://customer-portal.paddle.com/cpl_1?token=velo',
    });
  });

  test('[payment-t525] change sends the whole list of items, cancel and pause when they take effect, resume what the state needs; the subscription is mapped', async () => {
    const billing = await connected();
    await billing.change({
      subscriptionId,
      items: [{ priceId: 'pri_pro' }, { priceId: 'pri_seat' }],
      proration: 'now',
    });
    const [read, change] = api.requests().slice(-2);
    assert.equal(read?.method, 'GET');
    assert.equal(change?.method, 'PATCH');
    assert.equal(change.path, PATH);
    testMatch.same(change.body, {
      items: [
        // The quantity it has.
        { price_id: 'pri_pro', quantity: 3 },
        { price_id: 'pri_seat', quantity: 1 },
      ],
      proration_billing_mode: 'prorated_immediately',
      on_payment_failure: 'prevent_change',
    });
    const before = api.requests().length;
    for (const [proration, mode] of [
      [undefined, 'prorated_next_billing_period'],
      ['next-invoice', 'prorated_next_billing_period'],
      ['none', 'do_not_bill'],
    ] as const) {
      await billing.change({
        subscriptionId,
        items: [{ priceId: 'pri_pro', quantity: 5 }],
        proration,
      });
      testMatch.like(api.requests().at(-1)?.body, { proration_billing_mode: mode });
    }
    // Every quantity was given: nothing is read first.
    assert.equal(api.requests().length, before + 3);
    for (const [op, at, from] of [
      ['cancel', 'now', 'immediately'],
      ['cancel', 'period-end', 'next_billing_period'],
      ['pause', 'now', 'immediately'],
      ['pause', 'period-end', 'next_billing_period'],
    ] as const) {
      await billing[op]({ subscriptionId, at });
      assert.equal(api.requests().at(-1)?.path, `${PATH}/${op}`);
      testMatch.same(api.requests().at(-1)?.body, { effective_from: from });
    }
    next({ status: 'paused' });
    await billing.resume({ subscriptionId });
    assert.equal(api.requests().at(-1)?.path, `${PATH}/resume`);
    testMatch.same(api.requests().at(-1)?.body, { effective_from: 'immediately' });
    for (const action of ['cancel', 'pause']) {
      next({ scheduled_change: { action, effective_at: END, resume_at: null } });
      await billing.resume({ subscriptionId });
      assert.equal(api.requests().at(-1)?.method, 'PATCH');
      testMatch.same(api.requests().at(-1)?.body, { scheduled_change: null });
    }
    await billing.resume({ subscriptionId });
    assert.equal(api.requests().at(-1)?.method, 'GET');
    next({ status: 'canceled' });
    const over = await testTool.rejectionOf(billing.resume({ subscriptionId }));
    assert.ok(over instanceof BillingRejectedError, String(over));
    assert.equal(over.params['reason'], 'canceled');

    testMatch.same(await billing.get(subscriptionId), {
      id: SUBSCRIPTION,
      customerId: 'ctm_velo',
      status: 'active',
      providerStatus: 'active',
      items: [
        {
          priceId: 'pri_pro',
          quantity: 3,
          unitAmount: { value: 1050, currency: 'EUR' },
          interval: { unit: 'month', count: 1 },
        },
      ],
      currentPeriodStart: new Date(START),
      currentPeriodEnd: new Date(END),
      createdAt: new Date(START),
      reference: 'S-1001',
    });
    next({ scheduled_change: { action: 'cancel', effective_at: END, resume_at: null } });
    testMatch.like(await billing.get(subscriptionId), { status: 'active', endsAt: new Date(END) });
    next({ status: 'past_due' });
    testMatch.like(await billing.get(subscriptionId), {
      status: 'past-due',
      paymentUrl: 'https://buyer-portal.paddle.com/subscriptions/sub_velo/update',
    });
    next({
      status: 'trialing',
      items: [{ quantity: 1, trial_dates: { starts_at: START, ends_at: END }, price: {} }],
    });
    testMatch.like(await billing.get(subscriptionId), {
      status: 'trialing',
      trialEndsAt: new Date(END),
    });
    next({ status: 'new_one' });
    assert.equal((await billing.get(subscriptionId)).status, 'incomplete');
    api.next.push({ status: 200, body: {} });
    await assert.rejects(billing.get(subscriptionId), BillingProviderError);
  });
});

describe('notifications and errors', () => {
  test('[payment-t526] verify maps the events of a subscription and of its transactions; a forged one, a missing secret or key and an address in the clear are refused', async () => {
    const billing = await connected();
    const calls = api.requests().length;
    for (const [type, kind] of [
      ['subscription.created', 'created'],
      ['subscription.imported', 'created'],
      ['subscription.updated', 'changed'],
      ['subscription.past_due', 'changed'],
      ['subscription.canceled', 'canceled'],
    ] as const) {
      const [event] = await billing.verify(notificationOf(type));
      testMatch.like(event, {
        id: 'evt_1',
        type,
        kind,
        subscriptionId: SUBSCRIPTION,
        customerId: 'ctm_velo',
        status: 'active',
        reference: 'S-1001',
        occurredAt: new Date(START),
      });
    }
    for (const [type, kind] of [
      ['transaction.completed', 'invoice-paid'],
      ['transaction.payment_failed', 'payment-failed'],
    ] as const) {
      testMatch.same(await billing.verify(notificationOf(type, transactionOf())), [
        {
          id: 'evt_1',
          type,
          occurredAt: new Date(START),
          kind,
          subscriptionId: SUBSCRIPTION,
          customerId: 'ctm_velo',
          invoiceId: 'txn_1',
          amount: { value: 3150, currency: 'EUR' },
          reference: 'S-1001',
        },
      ]);
    }
    // `paid` comes before `completed` for the same payment; a one-off transaction is no invoice.
    for (const given of [
      notificationOf('transaction.paid', transactionOf()),
      notificationOf('transaction.completed', transactionOf({ subscription_id: null })),
      notificationOf('customer.updated', { id: 'ctm_velo' }),
    ]) {
      const [event] = await billing.verify(given);
      testMatch.same(Object.keys(event ?? {}).sort(), ['id', 'occurredAt', 'type']);
    }
    for (const given of [
      { headers: {}, body: '{}' },
      notificationOf('subscription.updated', subscriptionOf(), 'another'),
    ]) {
      await assert.rejects(billing.verify(given), BillingSignatureError);
    }
    // Verified here, without a call to Paddle.
    assert.equal(api.requests().length, calls);
    const none = await connected('none', { webhookSecret: undefined });
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf('subscription.updated'))),
      'leyyo.billing.paddle.missing-webhook-secret',
    );
    await assert.rejects(billing.get('sub_unknown'), BillingNotFoundError);
    api.next.push(errorOf(400, 'subscription_update_when_past_due'));
    const rejected = await testTool.rejectionOf(
      billing.cancel({ subscriptionId, at: 'period-end' }),
    );
    assert.ok(rejected instanceof BillingRejectedError, String(rejected));
    assert.equal(rejected.params['reason'], 'subscription_update_when_past_due');
    assert.equal(
      await testTool.rejectionCodeOf(connected('wrong', { apiKey: ' ' })),
      'leyyo.billing.paddle.missing-key',
    );
    assert.equal(BILLING_PADDLE_CONFIG, 'leyyo.billing.paddle.BillingPaddleConfig');
    assert.equal(BILLING_PADDLE_BASE_URL, 'https://api.paddle.com');
    assert.equal(BILLING_PADDLE_SANDBOX_URL, 'https://sandbox-api.paddle.com');
    assert.equal(typeof BillingPaddleConfig, 'function');
    const accepted = billingTransportCheck({
      kind: 'paddle',
      attach: (name, address, insecure) =>
        BillingPaddle.named(name)
          .configure({ ...KEYS, baseUrl: address, insecure })
          .attach(),
    });
    assert.equal(accepted.length, 1);
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t593] a change without a quantity or a resume whose first read fails is told as that read, never as an unknown outcome', async () => {
    const billing = await connected();
    for (const change of [
      () => billing.change({ subscriptionId: 'sub_1', items: [{ priceId: 'pri_1' }] }),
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
