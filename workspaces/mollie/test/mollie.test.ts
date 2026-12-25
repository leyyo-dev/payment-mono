import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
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
  PaymentOutcomeUnknownError,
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

/** What the metadata of a refund keeps of the key `refund-7`. */
const refundKey = createHash('sha256').update('refund-7').digest('base64url').slice(0, 32);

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
    await assert.rejects(
      payment.saveCustomer({ customer: { id: 'C-2' } }),
      PaymentOutcomeUnknownError,
    );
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
    await payment.capture({
      paymentId: 'tr_1',
      amount: { value: 900, currency: 'EUR' },
      idempotencyKey: 'refund-7',
    });
    const refund = await payment.refund({
      paymentId: 'tr_1',
      reason: 'damaged bike',
      reference: 'RF-1',
      idempotencyKey: 'refund-7',
    });
    api.next.push(paymentOf('tr_2', 'authorized'));
    await payment.cancel({ paymentId: 'tr_2' });
    api.next.push(paymentOf('tr_3', 'open'));
    testMatch.like(await payment.cancel({ paymentId: 'tr_3' }), { status: 'canceled' });
    const calls = since(before).map((r) => `${r.method} ${r.path}`);
    assert.equal(calls.length, 12);
    testMatch.same(calls, [
      // A partial capture reads the payment's currency first.
      'GET /v2/payments/tr_1',
      // With a key of the caller's own: whether it was done before.
      'GET /v2/payments/tr_1/captures',
      'POST /v2/payments/tr_1/captures',
      'GET /v2/payments/tr_1',
      'GET /v2/payments/tr_1',
      'GET /v2/payments/tr_1/refunds',
      'POST /v2/payments/tr_1/refunds',
      'GET /v2/payments/tr_2',
      'POST /v2/payments/tr_2/release-authorization',
      'GET /v2/payments/tr_2',
      'GET /v2/payments/tr_3',
      'DELETE /v2/payments/tr_3',
    ]);
    testMatch.same(since(before)[2]?.body, {
      amount: { currency: 'EUR', value: '9.00' },
      metadata: { captureKey: refundKey },
    });
    testMatch.same(since(before)[6]?.body, {
      amount: { currency: 'EUR', value: '10.50' },
      description: 'damaged bike',
      metadata: { reference: 'RF-1', refundKey },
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
      await payment.refund({ paymentId: 'tr_4', idempotencyKey: 'refund-7' });
      const post = since(before).find((r) => r.method === 'POST');
      testMatch.same(post?.body, { amount: money(sent), metadata: { refundKey } });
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

describe('a change made, its read after it failed', () => {
  test('[payment-t558] a capture or a release whose payment cannot be read is an unknown outcome, never "not found" or "busy"', async () => {
    const payment = await connected();
    for (const status of [429, 404]) {
      api.next.push({ status: 201, body: { id: 'cpt_1' } }, errorOf(status, 'fake'));
      const e = await testTool.rejectionOf(payment.capture({ paymentId: 'tr_1' }));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
    }
    api.next.push(paymentOf('tr_2', 'authorized'), { status: 202 }, errorOf(429, 'fake'));
    const e = await testTool.rejectionOf(payment.cancel({ paymentId: 'tr_2' }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
  });
});

describe('a cancel asked again', () => {
  test('[payment-t555] a payment that is canceled already is answered as it is, without a call that Mollie refuses', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(paymentOf('tr_2', 'canceled'), errorOf(422, 'Unprocessable Entity'));
    testMatch.like(await payment.cancel({ paymentId: 'tr_2' }), { status: 'canceled' });
    assert.equal(since(before).length, 1);
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t576] a cancel or a full refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.cancel({ paymentId: 'tr_2' }),
      () => payment.refund({ paymentId: 'tr_5' }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a full refund asked again after its answer was lost', () => {
  const own = { idempotencyKey: 'refund-7' };

  test('[payment-t599] the refund of its own key is answered; one of its reference only is named, never answered', async () => {
    const payment = await connected();
    // The key goes with every refund.
    await payment.refund({ paymentId: 'tr_1', reference: 'RF-1', ...own });
    testMatch.like(api.requests().at(-1)?.body, { metadata: { reference: 'RF-1', refundKey } });
    const eur = (value: string): object => ({ currency: 'EUR', value });
    const nothing = paymentOf('tr_5', 'paid', {
      amountRemaining: eur('0.00'),
      amountRefunded: eur('10.50'),
    });
    const refund = (id: string, status: string, metadata: object | null): object => ({
      id,
      status,
      paymentId: 'tr_5',
      amount: eur('5.25'),
      metadata,
    });
    const other = refund('re_1', 'refunded', { reference: 'RF-1' });
    const refunds = [
      refund('re_3', 'failed', { reference: 'RF-1', refundKey }),
      refund('re_2', 'refunded', { reference: 'RF-1', refundKey }),
      other,
      refund('re_0', 'refunded', null),
    ];
    api.next.push(nothing, { status: 200, body: { _embedded: { refunds } } });
    testMatch.like(await payment.refund({ paymentId: 'tr_5', reference: 'RF-1', ...own }), {
      id: 're_2',
      paymentId: 'tr_5',
      status: 'succeeded',
      amount: { value: 525, currency: 'EUR' },
    });
    // A refund of the reference may be another call's: its id is told, not its answer.
    for (const [request, params] of [
      [{ reference: 'RF-1', ...own }, { refundId: 're_1' }],
      [{ reference: 'RF-1' }, { refundId: 're_1' }],
      [own, {}],
    ] as const) {
      const before = api.requests().length;
      api.next.push(nothing, { status: 200, body: { _embedded: { refunds: [other] } } });
      const e = await testTool.rejectionOf(payment.refund({ paymentId: 'tr_5', ...request }));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      testMatch.like(e.params, { reason: 'nothing-left', ...params });
      assert.equal('refundId' in e.params, 'refundId' in params);
      assert.ok(since(before).every((r) => r.method === 'GET'));
    }
    // None of its reference, and no key of its own: refused as before.
    api.next.push(nothing, { status: 200, body: { _embedded: { refunds } } });
    await assert.rejects(
      payment.refund({ paymentId: 'tr_5', reference: 'RF-9' }),
      PaymentRejectedError,
    );
  });

  test('[payment-t606] a payment of which nothing was captured is refused, not an unknown outcome', async () => {
    const payment = await connected();
    const zero = { currency: 'EUR', value: '0.00' };
    api.next.push(paymentOf('tr_5', 'authorized', { amountRemaining: zero, amountCaptured: zero }));
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'tr_5', ...own }));
    assert.ok(e instanceof PaymentRejectedError, String(e));
    assert.equal(e.params['reason'], 'not-captured');
  });
});

describe('a change asked again after Mollie forgot its key', () => {
  const eur = (value: string): object => ({ currency: 'EUR', value });
  const part = { value: 400, currency: 'EUR' };
  const paid = paymentOf('tr_5', 'paid', {
    amountRemaining: eur('6.50'),
    amountRefunded: eur('4.00'),
  });
  const refunds = (...list: object[]): { status: number; body: object } => ({
    status: 200,
    body: { _embedded: { refunds: list } },
  });
  const made = (metadata: object | null): object => ({
    id: 're_2',
    status: 'refunded',
    paymentId: 'tr_5',
    amount: eur('4.00'),
    metadata,
  });
  const posts = (from: number): number => since(from).filter((r) => r.method === 'POST').length;
  const own = { paymentId: 'tr_5', idempotencyKey: 'refund-7' };

  test('[payment-t608] a part refund is answered with the one of its key, never paid twice', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(paid, refunds(made({ refundKey })));
    testMatch.like(await payment.refund({ ...own, amount: part }), { id: 're_2' });
    // All that is left, when the first call was for a part of it.
    api.next.push(paid, refunds(made({ refundKey })));
    testMatch.like(await payment.refund(own), { id: 're_2' });
    assert.equal(posts(before), 0);
    // Another refund of the same amount is not it: this one is sent, once.
    api.next.push(paid, refunds(made({ refundKey: 'other' }), made(null)));
    await payment.refund({ ...own, amount: part });
    assert.equal(posts(before), 1);
    // A list that cannot be read: nothing is sent.
    api.next.push(paid, { status: 503, body: {} });
    await assert.rejects(payment.refund({ ...own, amount: part }), PaymentUnavailableError);
    assert.equal(posts(before), 1);
  });

  test('[payment-t609] a part capture is answered with the payment when the one of its key was made', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const captures = (...list: object[]): { status: number; body: object } => ({
      status: 200,
      body: { _embedded: { captures: list } },
    });
    const authorized = paymentOf('tr_5', 'authorized');
    const mark = { captureKey: refundKey };
    const capture = { id: 'cpt_1', status: 'succeeded', amount: eur('4.00'), metadata: mark };
    api.next.push(authorized, captures(capture), paid);
    testMatch.like(await payment.capture({ ...own, amount: part }), { id: 'tr_5' });
    assert.equal(posts(before), 0);
    // One that failed took no money.
    api.next.push(authorized, captures({ ...capture, status: 'failed' }));
    await payment.capture({ ...own, amount: part });
    assert.equal(posts(before), 1);
    testMatch.like(since(before).find((r) => r.method === 'POST')?.body, { metadata: mark });
  });

  test('[payment-t615] a key Mollie knows with another body (an older version sent it) is looked up, never told as refused', async () => {
    const payment = await connected();
    const known = { status: 400, body: { status: 400, title: 'Bad Request' } };
    const call = { ...own, amount: part };
    api.next.push(paid, refunds(), known, refunds(made({ reference: 'RF-1' })));
    const e = await testTool.rejectionOf(payment.refund(call));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'unknown-key', idempotencyKey: 'refund-7' });
    // A concurrent call of the key made it meanwhile.
    api.next.push(paid, refunds(), known, refunds(made({ refundKey })));
    testMatch.like(await payment.refund(call), { id: 're_2' });
    // The second list cannot be read: still unknown.
    api.next.push(paid, refunds(), known, { status: 503, body: {} });
    await assert.rejects(payment.refund(call), PaymentOutcomeUnknownError);
    // Without a key of the caller's own it is a refusal.
    api.next.push(paid, known);
    const plain = await testTool.rejectionOf(payment.refund({ paymentId: 'tr_5', amount: part }));
    assert.ok(!(plain instanceof PaymentOutcomeUnknownError), String(plain));
  });

  test('[payment-t627] the key of a change of another amount is never answered with it, and nothing is sent', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const other = { ...own, amount: { value: 650, currency: 'EUR' } };
    api.next.push(paid, refunds(made({ refundKey })));
    await unknown(payment.refund(other));
    const captures = [{ id: 'cpt_1', status: 'succeeded', amount: eur('4.00') }].map((c) => ({
      ...c,
      metadata: { captureKey: refundKey },
    }));
    api.next.push(paymentOf('tr_5', 'authorized'), {
      status: 200,
      body: { _embedded: { captures } },
    });
    await unknown(payment.capture(other));
    assert.equal(posts(before), 0);
  });

  test('[payment-t628] the refund of the key is found on a later page; a list too long to read sends nothing', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const page = (...list: object[]): { status: number; body: object } => ({
      status: 200,
      body: {
        _embedded: { refunds: list, captures: list },
        _links: { next: { href: 'https://other.example/v2/refunds?from=re_9&limit=250' } },
      },
    });
    api.next.push(paid, page(made({ refundKey: 'other' })), refunds(made({ refundKey })));
    testMatch.like(await payment.refund({ ...own, amount: part }), { id: 're_2' });
    assert.equal(
      new URL(since(before).at(-1)?.url ?? '', 'http://x').searchParams.get('from'),
      're_9',
    );
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    for (const change of [payment.refund.bind(payment), payment.capture.bind(payment)]) {
      api.next.push(paid, ...Array.from({ length: 20 }, () => page()));
      await unknown(change({ ...own, amount: part }));
      assert.equal(api.next.length, 0);
    }
    assert.equal(posts(before), 0);
  });
});
