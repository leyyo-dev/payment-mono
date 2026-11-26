import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentUnavailableError,
  PaymentUnsupportedError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_SQUARE_API_VERSION,
  PAYMENT_SQUARE_BASE_URL,
  PAYMENT_SQUARE_CONFIG,
  PAYMENT_SQUARE_SANDBOX_URL,
  PaymentSquare,
  PaymentSquareConfig,
  type PaymentSquareOptions,
} from '@leyyo/payment-square';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, paymentOf, UPDATED } from './square-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Square connection to the fake, open. */
async function connected(extra: Partial<PaymentSquareOptions> = {}): Promise<PaymentSquare> {
  attachFetch();
  const payment = PaymentSquare.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t232] a payment of a source id: the token as Bearer, Square-Version, the key in the body', async () => {
    const before = api.requests().length;
    const payment = await connected();
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental',
      customer: { email: 'rider@velo.example', id: 'C-1' },
      capture: 'manual',
      paymentMethod: 'cnon:card-nonce-ok',
      idempotencyKey: 'order-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v2/payments');
    assert.equal(request.headers.authorization, 'Bearer velo-sandbox-token');
    assert.equal(request.headers['square-version'], PAYMENT_SQUARE_API_VERSION);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      idempotency_key: 'order-1001',
      source_id: 'cnon:card-nonce-ok',
      amount_money: { amount: 1050, currency: 'EUR' },
      autocomplete: false,
      location_id: 'LVELO',
      reference_id: 'R-1001',
      note: 'Bike rental',
      buyer_email_address: 'rider@velo.example',
    });
    testMatch.like(made, { status: 'authorized', reference: 'R-1001' });
  });

  test('[payment-t233] a payment link of an order with its lines', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const checkout = await payment.checkout({
      ...ORDER,
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      customer: { email: 'rider@velo.example' },
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
      idempotencyKey: 'link-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v2/online-checkout/payment-links');
    testMatch.same(request.body, {
      idempotency_key: 'link-1001',
      order: {
        location_id: 'LVELO',
        reference_id: 'R-1001',
        line_items: [
          { name: 'City bike', quantity: '2', base_price_money: { amount: 300, currency: 'EUR' } },
          { name: 'Helmet', quantity: '1', base_price_money: { amount: 450, currency: 'EUR' } },
        ],
      },
      checkout_options: { redirect_url: 'https://velo.example/done' },
      pre_populated_data: { buyer_email: 'rider@velo.example' },
      payment_note: 'Bike rental',
    });
    assert.ok(checkout.url.startsWith('https://square.link/'));
  });

  test('[payment-t234] complete, cancel and refunds; a full refund reads what is left first', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: 'P7' }), { status: 'succeeded' });
    testMatch.like(await payment.cancel({ paymentId: 'P8' }), { status: 'canceled' });
    await payment.refund({
      paymentId: 'P7',
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged',
    });
    api.next.push(
      paymentOf('P7', 'COMPLETED', { refunded_money: { amount: 300, currency: 'EUR' } }),
    );
    const full = await payment.refund({ paymentId: 'P7' });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      [
        'POST /v2/payments/P7/complete',
        'POST /v2/payments/P8/cancel',
        // A partial refund reads the payment's currency first.
        'GET /v2/payments/P7',
        'POST /v2/refunds',
        'GET /v2/payments/P7',
        'POST /v2/refunds',
      ],
    );
    testMatch.like(requests[3]?.body, {
      payment_id: 'P7',
      amount_money: { amount: 300, currency: 'EUR' },
      reason: 'damaged',
    });
    testMatch.like(full, { status: 'pending', amount: { value: 750, currency: 'EUR' } });
    await assert.rejects(
      payment.capture({ paymentId: 'P7', amount: { value: 100, currency: 'EUR' } }),
      PaymentUnsupportedError,
    );
  });

  test('[payment-t235] statuses: refunded money and a failed card', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [paymentOf('P1', 'PENDING'), { status: 'pending' }],
      [
        paymentOf('P1', 'COMPLETED', { refunded_money: { amount: 50, currency: 'EUR' } }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [
        paymentOf('P1', 'COMPLETED', { refunded_money: { amount: 1050, currency: 'EUR' } }),
        { status: 'refunded' },
      ],
      [
        paymentOf('P1', 'FAILED', { card_details: { errors: [{ code: 'GENERIC_DECLINE' }] } }),
        { status: 'failed', failure: 'GENERIC_DECLINE' },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('P1');
      assert.equal(read.id, 'P1');
      testMatch.like(read, expected);
    }
  });

  test('[payment-t236] refused before the call', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const link = { ...ORDER, returnUrl: 'https://velo.example/r' };
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: '4242424242424242' })],
      ['payment-method', payment.create(ORDER)],
      ['metadata', payment.create({ ...ORDER, paymentMethod: 'cnon:x', metadata: { a: 'b' } })],
      [
        'idempotency-key',
        payment.create({ ...ORDER, paymentMethod: 'cnon:x', idempotencyKey: 'k'.repeat(46) }),
      ],
      [
        'reference',
        payment.create({ ...ORDER, paymentMethod: 'cnon:x', reference: 'r'.repeat(41) }),
      ],
      ['capture', payment.checkout({ ...link, capture: 'manual' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });
});

describe('notifications', () => {
  test("[payment-t237] the example of Square's docs and a signed event", async () => {
    // Square's documented example: key asdf1234, https://example.com/webhook, {"hello":"world"}.
    const example = await connected({
      webhookSecret: 'asdf1234',
      webhookUrl: 'https://example.com/webhook',
    });
    const [hello] = await example.verify({
      headers: { 'x-square-hmacsha256-signature': '2kRE5qRU2tR+tBGlDwMEw2avJ7QM4ikPYD/PJ3bd9Og=' },
      body: '{"hello":"world"}',
    });
    assert.equal(hello?.type, 'unknown');
    payments.$testReset();
    const payment = await connected();
    const [event] = await payment.verify(notificationOf(UPDATED));
    testMatch.like(event, {
      id: 'e-1',
      type: 'payment.updated',
      paymentId: 'P1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    // Another URL is another signature.
    await assert.rejects(
      payment.verify(notificationOf(UPDATED, KEYS.webhookSecret, 'https://other.example/')),
      PaymentSignatureError,
    );
  });

  test('[payment-t238] a refund event; no key is a developer error', async () => {
    const payment = await connected();
    const [event] = await payment.verify(
      notificationOf({
        type: 'refund.updated',
        event_id: 'e-2',
        data: {
          object: {
            refund: {
              id: 'R1',
              payment_id: 'P1',
              status: 'COMPLETED',
              amount_money: { amount: 50, currency: 'EUR' },
            },
          },
        },
      }),
    );
    testMatch.like(event, { refundId: 'R1', paymentId: 'P1', amount: { value: 50 } });
    const none = PaymentSquare.named('none')
      .configure({ accessToken: 't', locationId: 'L' })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf(UPDATED))),
      'leyyo.payment.square.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t239] the codes and categories of Square first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'AUTHENTICATION_ERROR', 'UNAUTHORIZED'), PaymentAuthenticationError],
      [errorOf(403, 'AUTHENTICATION_ERROR', 'INSUFFICIENT_SCOPES'), PaymentAuthenticationError],
      [errorOf(402, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS'), PaymentDeclinedError],
      [errorOf(400, 'PAYMENT_METHOD_ERROR', 'CVV_FAILURE'), PaymentDeclinedError],
      [errorOf(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND'), PaymentNotFoundError],
      [errorOf(400, 'INVALID_REQUEST_ERROR', 'IDEMPOTENCY_KEY_REUSED'), PaymentConflictError],
      [errorOf(429, 'RATE_LIMIT_ERROR', 'RATE_LIMITED'), PaymentQuotaError],
      [errorOf(400, 'INVALID_REQUEST_ERROR', 'INVALID_VALUE'), PaymentRejectedError],
      [errorOf(500, 'API_ERROR', 'INTERNAL_SERVER_ERROR'), PaymentProviderError],
      [errorOf(503, 'API_ERROR', 'SERVICE_UNAVAILABLE'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('P1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: {} });
    await assert.rejects(payment.get('P1'), PaymentProviderError);
  });

  test('[payment-t240] a server nothing listens on; the sandbox address', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('P1'), PaymentUnavailableError);
    const sandbox = PaymentSquare.named('sandbox')
      .configure({ accessToken: 't', locationId: 'L', isSandbox: true })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, PAYMENT_SQUARE_SANDBOX_URL);
    const empty = PaymentSquare.named('empty')
      .configure({ accessToken: '', locationId: 'L' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(empty.connect()),
      'leyyo.payment.square.missing-token',
    );
  });

  test("[payment-t241] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(402, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS'));
    const e = await testTool.rejectionOf(payment.get('P1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'INSUFFICIENT_FUNDS');
  });
});

describe('package', () => {
  test('[payment-t242] the config and the addresses', () => {
    assert.equal(PAYMENT_SQUARE_CONFIG, 'leyyo.payment.square.PaymentSquareConfig');
    assert.equal(PAYMENT_SQUARE_BASE_URL, 'https://connect.squareup.com');
    assert.equal(typeof PaymentSquareConfig, 'function');
  });
});
