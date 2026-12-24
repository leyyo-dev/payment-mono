import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  BillingInvalidError,
  BillingNotFoundError,
  BillingProviderError,
  BillingRejectedError,
  BillingSignatureError,
  billings,
} from '@leyyo/billing';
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
    testMatch.same(formOf(request), {
      customer: 'cus_velo',
      'items[0][price]': 'price_pro',
      'items[0][quantity]': '3',
      // Without a quantity: a price billed by its usage takes none.
      'items[1][price]': 'price_usage',
      default_payment_method: 'pm_1',
      trial_period_days: '14',
      'discounts[0][coupon]': 'WELCOME',
      'metadata[reference]': 'S-1001',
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
});
