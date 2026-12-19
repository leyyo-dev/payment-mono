import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentUnavailableError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_MOLLIE_BASE_URL,
  PAYMENT_MOLLIE_CONFIG,
  PaymentMollie,
  PaymentMollieConfig,
  type PaymentMollieOptions,
} from '@leyyo/payment-mollie';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, errorOf, KEYS, PAID, paymentOf, signedOf } from './mollie-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Mollie connection to the fake, open. */
async function connected(extra: Partial<PaymentMollieOptions> = {}): Promise<PaymentMollie> {
  attachFetch();
  const payment = PaymentMollie.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const ORDER = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/done',
};

describe('requests', () => {
  test('[payment-t173] a checkout is a payment: the key as Bearer, Idempotency-Key, the checkout page', async () => {
    const before = api.requests().length;
    const payment = await connected({ webhookUrl: 'https://velo.example/hooks/mollie' });
    // No call at connect.
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      ...ORDER,
      description: 'Bike rental',
      cancelUrl: 'https://velo.example/cancel',
      customer: { email: 'rider@velo.example', name: 'Deniz Rider' },
      metadata: { channel: 'web' },
      locale: 'tr',
      capture: 'manual',
      idempotencyKey: 'order-1001',
    });
    const [request] = since(before);
    assert.equal(request?.path, '/v2/payments');
    assert.equal(request.headers.authorization, 'Bearer test_velo');
    assert.equal(request.headers['idempotency-key'], 'order-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      amount: { currency: 'EUR', value: '10.50' },
      description: 'Bike rental',
      redirectUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      webhookUrl: 'https://velo.example/hooks/mollie',
      locale: 'tr_TR',
      captureMode: 'manual',
      billingAddress: { email: 'rider@velo.example' },
      metadata: { channel: 'web', reference: 'R-1001' },
    });
    assert.ok(checkout.url.startsWith('https://www.mollie.com/checkout/'));
    assert.equal(checkout.paymentId, checkout.id);
  });

  test('[payment-t174] create with a card token of Mollie Components', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const made = await payment.create({ ...ORDER, paymentMethod: 'tkn_velo' });
    assert.equal(since(before).length, 1);
    testMatch.like(since(before)[0]?.body, {
      method: 'creditcard',
      cardToken: 'tkn_velo',
      description: 'R-1001',
    });
    testMatch.like(made, { status: 'requires-action', action: { kind: 'redirect' } });
  });

  test('[payment-t440] saveCustomer keeps the name, the e-mail and the own id; deleteCustomer deletes it', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'C-1',
        name: 'Deniz Rider',
        email: 'rider@velo.example',
        phone: '+12025550142',
        ip: '203.0.113.7',
      },
      idempotencyKey: 'customer-1',
    });
    const bare = await payment.saveCustomer({ customer: {} });
    await payment.deleteCustomer(saved.id);
    const [create, empty, remove] = since(before);
    assert.equal(`${String(create?.method)} ${String(create?.path)}`, 'POST /v2/customers');
    assert.equal(create?.headers['idempotency-key'], 'customer-1');
    // The phone and the IP address stay with the application.
    testMatch.same(create.body, {
      name: 'Deniz Rider',
      email: 'rider@velo.example',
      metadata: { reference: 'C-1' },
    });
    testMatch.same(empty?.body, {});
    testMatch.same(saved, { id: saved.id, reference: 'C-1' });
    assert.ok(saved.id.startsWith('cst_'));
    testMatch.same(bare, { id: bare.id });
    assert.equal(
      `${String(remove?.method)} ${String(remove?.path)}`,
      `DELETE /v2/customers/${saved.id}`,
    );
    assert.equal(remove?.headers['idempotency-key'], undefined);
    api.next.push({ status: 201, body: { resource: 'customer' } });
    await assert.rejects(payment.saveCustomer({ customer: { id: 'C-2' } }), PaymentProviderError);
    api.next.push(errorOf(404, 'Not Found'));
    await assert.rejects(payment.deleteCustomer('cst_gone'), PaymentNotFoundError);
    // Mandates are read and revoked through native: no half of saved-methods.
    assert.equal(payment.supports('saved-methods'), false);
  });

  test('[payment-t441] create with a customer: a mandate is charged as recurring, anything else is the first payment', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const charged = await payment.create({
      amount: ORDER.amount,
      reference: 'R-1001',
      customerId: 'cst_8wmqcHMN4U',
      paymentMethod: 'mdt_h3gAaD5zP',
      idempotencyKey: 'renewal-7',
    });
    await payment.create({ ...ORDER, customerId: 'cst_8wmqcHMN4U', paymentMethod: 'tkn_velo' });
    await payment.create({ ...ORDER, customerId: 'cst_8wmqcHMN4U' });
    const [recurring, token, page] = since(before);
    assert.equal(recurring?.headers['idempotency-key'], 'renewal-7');
    // No page to return to: nobody is there.
    testMatch.same(recurring.body, {
      amount: { currency: 'EUR', value: '10.50' },
      description: 'R-1001',
      metadata: { reference: 'R-1001' },
      mandateId: 'mdt_h3gAaD5zP',
      customerId: 'cst_8wmqcHMN4U',
      sequenceType: 'recurring',
    });
    testMatch.like(charged, { status: 'pending', amount: { value: 1050, currency: 'EUR' } });
    assert.equal(charged.action, undefined);
    testMatch.like(token?.body, {
      redirectUrl: 'https://velo.example/done',
      method: 'creditcard',
      cardToken: 'tkn_velo',
      customerId: 'cst_8wmqcHMN4U',
      sequenceType: 'first',
    });
    const first = page?.body as Readonly<Record<string, unknown>>;
    testMatch.like(first, { customerId: 'cst_8wmqcHMN4U', sequenceType: 'first' });
    assert.equal('method' in first || 'cardToken' in first || 'mandateId' in first, false);
    // Without a customer nothing of a sequence is sent.
    await payment.create({ ...ORDER, paymentMethod: 'tkn_velo' });
    const plain = since(before).at(-1)?.body as Readonly<Record<string, unknown>>;
    assert.equal('customerId' in plain || 'sequenceType' in plain, false);
  });

  test('[payment-t442] refused before the call: a mandate without its customer, a first payment without a return page', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const order = { amount: ORDER.amount, reference: 'R-1001' };
    const cases = [
      ['customer-id', { ...ORDER, paymentMethod: 'mdt_h3gAaD5zP' }],
      ['return-url', { ...order, customerId: 'cst_8wmqcHMN4U' }],
      ['return-url', { ...order, customerId: 'cst_8wmqcHMN4U', paymentMethod: 'tkn_velo' }],
      ['customer-id', { ...ORDER, customerId: 'cst 1', paymentMethod: 'mdt_h3gAaD5zP' }],
    ] as const;
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.create(request));
      assert.ok(e instanceof PaymentInvalidError, field);
      assert.equal(e.params['field'], field);
    }
    assert.equal(since(before).length, 0);
    // A mandate Mollie no longer takes (revoked, of another customer) is its refusal.
    api.next.push(errorOf(422, 'Unprocessable Entity'));
    await assert.rejects(
      payment.create({ ...order, customerId: 'cst_8wmqcHMN4U', paymentMethod: 'mdt_gone' }),
      PaymentRejectedError,
    );
  });

  test('[payment-t345] the items go as order lines; without items no lines are sent', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.checkout({
      ...ORDER,
      items: [
        { id: 'helmet-m', name: 'Helmet', quantity: 2, unitAmount: 225 },
        { name: 'Bike rental', quantity: 1, unitAmount: 600 },
      ],
    });
    await payment.checkout(ORDER);
    const [withItems, without] = since(before);
    testMatch.same((withItems?.body as { lines?: unknown }).lines, [
      {
        description: 'Helmet',
        quantity: 2,
        unitPrice: { currency: 'EUR', value: '2.25' },
        totalAmount: { currency: 'EUR', value: '4.50' },
        sku: 'helmet-m',
      },
      {
        description: 'Bike rental',
        quantity: 1,
        unitPrice: { currency: 'EUR', value: '6.00' },
        totalAmount: { currency: 'EUR', value: '6.00' },
      },
    ]);
    assert.equal((without?.body as { lines?: unknown }).lines, undefined);
    const e = await testTool.rejectionOf(
      payment.checkout({
        ...ORDER,
        items: [{ name: 'x'.repeat(256), quantity: 1, unitAmount: 1050 }],
      }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'items');
  });

  test('[payment-t175] refused before the call: no return page, a long text, a locale, an expiry', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['return-url', payment.create({ amount: ORDER.amount, reference: 'R-1' })],
      ['description', payment.checkout({ ...ORDER, description: 'x'.repeat(256) })],
      ['locale', payment.checkout({ ...ORDER, locale: 'ja' })],
      ['locale', payment.checkout({ ...ORDER, locale: 'en-JP' })],
      ['metadata', payment.checkout({ ...ORDER, metadata: { reference: 'x' } })],
      [
        'metadata',
        payment.checkout({ ...ORDER, metadata: { a: 'x'.repeat(500), b: 'y'.repeat(500) } }),
      ],
      ['expires-at', payment.checkout({ ...ORDER, expiresAt: new Date(Date.now() + 3_600_000) })],
      ['reason', payment.refund({ paymentId: 'tr_1', reason: 'x'.repeat(256) })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });

  test('[payment-t176] a capture, a refund of what is left, a release and a cancel', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.capture({ paymentId: 'tr_1', amount: { value: 900, currency: 'EUR' } });
    const refund = await payment.refund({
      paymentId: 'tr_1',
      reason: 'damaged bike',
      reference: 'RF-1',
    });
    api.next.push(paymentOf('tr_2', 'authorized'));
    await payment.cancel({ paymentId: 'tr_2' });
    api.next.push(paymentOf('tr_3', 'open'));
    testMatch.like(await payment.cancel({ paymentId: 'tr_3' }), { status: 'canceled' });
    const calls = since(before).map((r) => `${r.method} ${r.path}`);
    assert.equal(calls.length, 10);
    testMatch.same(calls, [
      // A partial capture reads the payment's currency first.
      'GET /v2/payments/tr_1',
      'POST /v2/payments/tr_1/captures',
      'GET /v2/payments/tr_1',
      'GET /v2/payments/tr_1',
      'POST /v2/payments/tr_1/refunds',
      'GET /v2/payments/tr_2',
      'POST /v2/payments/tr_2/release-authorization',
      'GET /v2/payments/tr_2',
      'GET /v2/payments/tr_3',
      'DELETE /v2/payments/tr_3',
    ]);
    testMatch.same(since(before)[1]?.body, { amount: { currency: 'EUR', value: '9.00' } });
    testMatch.same(since(before)[4]?.body, {
      amount: { currency: 'EUR', value: '10.50' },
      description: 'damaged bike',
      metadata: { reference: 'RF-1' },
    });
    testMatch.like(refund, { status: 'pending', paymentId: 'tr_1', amount: { value: 1050 } });
  });

  test('[payment-t323] a full refund never sends more than the payment took', async () => {
    const payment = await connected();
    const money = (value: string): Readonly<Record<string, string>> => ({ currency: 'EUR', value });
    const cases: [Readonly<Record<string, unknown>>, string][] = [
      // amountRemaining above the payment (not bounded by Mollie's docs): the payment's amount.
      [{ amountRemaining: money('25.00'), amountRefunded: money('0.00') }, '10.50'],
      // A capture of a part, refunded in part: what is left of the capture.
      [
        {
          amountRemaining: money('10.50'),
          amountCaptured: money('8.00'),
          amountRefunded: money('2.00'),
        },
        '6.00',
      ],
      // amountRemaining below the rest: amountRemaining.
      [{ amountRemaining: money('3.00'), amountRefunded: money('1.00') }, '3.00'],
    ];
    for (const [fields, sent] of cases) {
      api.next.push(paymentOf('tr_4', 'paid', fields), paymentOf('tr_4', 'paid', fields));
      const before = api.requests().length;
      await payment.refund({ paymentId: 'tr_4' });
      const post = since(before).find((r) => r.method === 'POST');
      testMatch.same(post?.body, { amount: money(sent) });
    }
    // Nothing left: refused before anything is sent, never a refund of 0.00.
    for (const fields of [
      { amountRemaining: money('0.00') },
      { amountRemaining: money('5.00'), amountRefunded: money('10.50') },
    ]) {
      api.next.push(paymentOf('tr_5', 'paid', fields), paymentOf('tr_5', 'paid', fields));
      const before = api.requests().length;
      await assert.rejects(payment.refund({ paymentId: 'tr_5' }), PaymentRejectedError);
      assert.equal(since(before).filter((r) => r.method === 'POST').length, 0);
    }
  });

  test('[payment-t177] statuses of a payment, its refunds and its failure', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [paymentOf('tr_1', 'open'), { status: 'requires-action', action: { kind: 'redirect' } }],
      [paymentOf('tr_1', 'pending'), { status: 'pending' }],
      [paymentOf('tr_1', 'authorized'), { status: 'authorized' }],
      [paymentOf('tr_1', 'expired'), { status: 'expired' }],
      [
        paymentOf('tr_1', 'failed', { details: { failureReason: 'insufficient_funds' } }),
        { status: 'failed', failure: 'insufficient_funds' },
      ],
      [
        paymentOf('tr_1', 'paid', { amountRefunded: { currency: 'EUR', value: '1.00' } }),
        { status: 'partially-refunded', refundedAmount: { value: 100 } },
      ],
      [
        paymentOf('tr_1', 'paid', { amountRefunded: { currency: 'EUR', value: '10.50' } }),
        { status: 'refunded' },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('tr_1');
      assert.equal(read.reference, 'R-1001');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t178] a classic webhook is the payment read from the API', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const [event] = await payment.verify({
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'id=tr_7UhSN1zuXS',
    });
    testMatch.like(event, { paymentId: 'tr_7UhSN1zuXS', status: 'succeeded', reference: 'R-1001' });
    assert.equal(since(before)[0]?.path, '/v2/payments/tr_7UhSN1zuXS');
    api.next.push(errorOf(404, 'Not Found'));
    await assert.rejects(
      payment.verify({ headers: {}, body: 'id=tr_unknown' }),
      PaymentSignatureError,
    );
    for (const body of ['id=re_1', 'id=tr_1&status=paid', 'id=tr_1/../x']) {
      await assert.rejects(payment.verify({ headers: {}, body }), PaymentSignatureError);
    }
  });

  test('[payment-t179] a next-gen webhook is checked against X-Mollie-Signature', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const [event] = await payment.verify(signedOf(PAID));
    testMatch.like(event, {
      id: PAID.id,
      type: 'payment.paid',
      paymentId: 'tr_7UhSN1zuXS',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    assert.equal(api.requests().length, before);
    await assert.rejects(payment.verify(signedOf(PAID, 'other')), PaymentSignatureError);
    const none = PaymentMollie.named('none')
      .configure({ apiKey: KEYS.apiKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(signedOf(PAID))),
      'leyyo.payment.mollie.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test("[payment-t180] the status of Mollie's answer", async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'Unauthorized Request'), PaymentAuthenticationError],
      [errorOf(404, 'Not Found'), PaymentNotFoundError],
      [errorOf(409, 'Conflict'), PaymentConflictError],
      [errorOf(422, 'Unprocessable Entity'), PaymentRejectedError],
      [errorOf(429, 'Too Many Requests'), PaymentQuotaError],
      [errorOf(500, 'Internal Server Error'), PaymentProviderError],
      [errorOf(503, 'Service Unavailable'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('tr_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: 'tr_1' } });
    await assert.rejects(payment.get('tr_1'), PaymentProviderError);
  });

  test('[payment-t181] a server nothing listens on, and a key of no kind', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('tr_1'), PaymentUnavailableError);
    const wrong = PaymentMollie.named('wrong').configure({ apiKey: 'velo' }).attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.mollie.missing-key',
    );
  });
});

describe('package', () => {
  test('[payment-t182] the config and the default address', () => {
    assert.equal(PAYMENT_MOLLIE_CONFIG, 'leyyo.payment.mollie.PaymentMollieConfig');
    assert.equal(PAYMENT_MOLLIE_BASE_URL, 'https://api.mollie.com');
    assert.equal(typeof PaymentMollieConfig, 'function');
  });
});
