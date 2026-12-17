import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, BaseError } from '@leyyo/core';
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
  PAYMENT_MERCADOPAGO_BASE_URL,
  PAYMENT_MERCADOPAGO_CONFIG,
  PaymentMercadopago,
  PaymentMercadopagoConfig,
  type PaymentMercadopagoOptions,
} from '@leyyo/payment-mercadopago';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, errorOf, KEYS, notificationOf, paymentOf } from './mercadopago-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Mercado Pago connection to the fake, open. */
async function connected(
  extra: Partial<PaymentMercadopagoOptions> = {},
): Promise<PaymentMercadopago> {
  attachFetch();
  const payment = PaymentMercadopago.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = { amount: { value: 1050, currency: 'BRL' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t161] a preference: Bearer, the idempotency key, items as decimal numbers', async () => {
    const before = api.requests().length;
    const payment = await connected({ notificationUrl: 'https://velo.example/hooks/mp' });
    assert.equal(api.requests().length, before);
    const expiresAt = new Date('2030-01-02T03:04:05.000Z');
    const checkout = await payment.checkout({
      ...ORDER,
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      customer: { name: 'Deniz Rider', email: 'rider@velo.example' },
      metadata: { channel: 'web' },
      expiresAt,
      idempotencyKey: 'order-1001',
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/checkout/preferences');
    assert.equal(request.headers.authorization, 'Bearer TEST-velo-token');
    assert.equal(request.headers['x-idempotency-key'], 'order-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      items: [
        { id: 'bike', title: 'City bike', quantity: 2, unit_price: 3, currency_id: 'BRL' },
        { title: 'Helmet', quantity: 1, unit_price: 4.5, currency_id: 'BRL' },
      ],
      payer: { name: 'Deniz Rider', email: 'rider@velo.example' },
      back_urls: {
        success: 'https://velo.example/done',
        pending: 'https://velo.example/done',
        failure: 'https://velo.example/cancel',
      },
      auto_return: 'approved',
      external_reference: 'R-1001',
      metadata: { channel: 'web' },
      notification_url: 'https://velo.example/hooks/mp',
      expires: true,
      expiration_date_to: '2030-01-02T03:04:05.000+00:00',
    });
    assert.ok(checkout.url.startsWith('https://www.mercadopago.com.br/'));
  });

  test('[payment-t162] a card payment: the method and the token, the payer, a deferred capture', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental',
      paymentMethod: 'master:cardtoken123',
      customer: { email: 'rider@velo.example' },
      capture: 'manual',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v1/payments');
    testMatch.same(request.body, {
      transaction_amount: 10.5,
      token: 'cardtoken123',
      payment_method_id: 'master',
      installments: 1,
      description: 'Bike rental',
      external_reference: 'R-1001',
      capture: false,
      payer: { email: 'rider@velo.example' },
    });
    testMatch.like(made, { status: 'authorized', amount: { value: 1050, currency: 'BRL' } });
  });

  test('[payment-t304] the method kind in paymentMethodType, the token alone in paymentMethod', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.create({
      ...ORDER,
      paymentMethod: 'cardtoken123',
      paymentMethodType: 'visa',
      customer: { email: 'rider@velo.example' },
    });
    const [request] = api.requests().slice(before);
    testMatch.like(request?.body, { token: 'cardtoken123', payment_method_id: 'visa' });
    const error = await testTool.rejectionOf(
      payment.create({
        ...ORDER,
        paymentMethod: 'visa:cardtoken123',
        paymentMethodType: 'visa',
        customer: { email: 'rider@velo.example' },
      }),
    );
    assert.equal((error as PaymentInvalidError).params['field'], 'payment-method');
  });

  test('[payment-t163] refused before the call: a method without its id, no e-mail, a reference, a manual checkout, three decimals', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      [
        'payment-method',
        payment.create({
          ...ORDER,
          paymentMethod: 'cardtoken123',
          customer: { email: 'a@velo.example' },
        }),
      ],
      ['payment-method', payment.create({ ...ORDER, customer: { email: 'a@velo.example' } })],
      ['customer', payment.create({ ...ORDER, paymentMethod: 'visa:t1' })],
      [
        'reference',
        payment.checkout({ ...ORDER, reference: 'R 1001', returnUrl: 'https://velo.example/r' }),
      ],
      [
        'capture',
        payment.checkout({ ...ORDER, capture: 'manual', returnUrl: 'https://velo.example/r' }),
      ],
      [
        'amount',
        payment.checkout({
          ...ORDER,
          amount: { value: 1005, currency: 'KWD' },
          returnUrl: 'https://velo.example/r',
        }),
      ],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });

  test('[payment-t164] a partial capture, a cancel and a refund without an amount read the currency', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.capture({ paymentId: '77', amount: { value: 900, currency: 'BRL' } });
    testMatch.like(await payment.cancel({ paymentId: '78' }), { status: 'canceled' });
    const refund = await payment.refund({ paymentId: '77' });
    // A partial capture reads the payment's currency first.
    const [captureRead, capture, cancel, refunded, read] = api.requests().slice(before);
    assert.equal(captureRead?.method, 'GET');
    assert.equal(capture?.method, 'PUT');
    assert.equal(capture.path, '/v1/payments/77');
    testMatch.same(capture.body, { capture: true, transaction_amount: 9 });
    testMatch.same(cancel?.body, { status: 'cancelled' });
    assert.equal(refunded?.path, '/v1/payments/77/refunds');
    testMatch.same(refunded.body, {});
    assert.equal(read?.method, 'GET');
    testMatch.like(refund, { status: 'succeeded', amount: { value: 1050, currency: 'BRL' } });
    const keys = [capture.headers, cancel?.headers, refunded.headers].map(
      (h) => h?.['x-idempotency-key'],
    );
    assert.equal(new Set(keys).size, 3);
  });

  test('[payment-t165] statuses: a challenge, a rejection, refunds', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [
        paymentOf(1, 'pending', {
          status_detail: 'pending_challenge',
          three_ds_info: { external_resource_url: 'https://acs.velo.example/3ds' },
        }),
        {
          status: 'requires-action',
          action: { kind: 'redirect', url: 'https://acs.velo.example/3ds' },
        },
      ],
      [paymentOf(1, 'in_process'), { status: 'pending' }],
      [
        paymentOf(1, 'rejected', { status_detail: 'cc_rejected_insufficient_amount' }),
        { status: 'failed', failure: 'cc_rejected_insufficient_amount' },
      ],
      [
        paymentOf(1, 'approved', { transaction_amount_refunded: 0.5 }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [paymentOf(1, 'refunded', { transaction_amount_refunded: 10.5 }), { status: 'refunded' }],
      [paymentOf(1, 'cancelled'), { status: 'canceled' }],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('1');
      assert.equal(read.id, '1');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t166] a signed notification is verified and its payment read from the API', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const [event] = await payment.verify(notificationOf('1001'));
    testMatch.like(event, {
      id: '12345',
      type: 'payment.updated',
      paymentId: '1001',
      status: 'authorized',
      amount: { value: 1050, currency: 'BRL' },
      reference: 'R-1001',
    });
    const [read] = api.requests().slice(before);
    assert.equal(read?.path, '/v1/payments/1001');
  });

  test("[payment-t344] the signed data.id is the one of the query: a body naming another payment is refused, a notification without a query takes the body's", async () => {
    const payment = await connected();
    const valid = notificationOf('1001');
    // The body names another payment than the signed query.
    const other = { ...valid, body: String(valid.body).replace('"1001"', '"1002"') };
    const refused = await testTool.rejectionOf(payment.verify(other));
    assert.ok(refused instanceof PaymentSignatureError);
    testMatch.like(refused.params, { reason: 'data-id' });
    // The query changed after signing.
    const moved = { ...valid, query: { 'data.id': '1002', type: 'payment' } };
    await assert.rejects(payment.verify(moved), PaymentSignatureError);
    // Without a query (a caller that does not pass it) the body's id is signed, as before.
    const { query, ...bare } = valid;
    assert.ok(query !== undefined);
    const [event] = await payment.verify(bare);
    assert.equal(event?.paymentId, '1001');
    // An id with letters is signed in lower case, also when the query has capitals.
    const lettered = notificationOf('A1B2');
    const [unread] = await payment.verify({ ...lettered, query: { 'data.id': 'A1B2' } });
    testMatch.like(unread, { type: 'payment.updated' });
    assert.equal(unread?.paymentId, undefined);
  });

  test('[payment-t167] another id, another request id, a wrong secret, no secret configured', async () => {
    const payment = await connected();
    const valid = notificationOf('1001');
    const cases = [
      { ...valid, body: String(valid.body).replace('"1001"', '"1002"') },
      { ...valid, headers: { ...valid.headers, 'x-request-id': 'other' } },
      notificationOf('1001', 'other'),
      { headers: { 'x-signature': 'ts=1' }, body: '{}' },
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    const none = PaymentMercadopago.named('none')
      .configure({ accessToken: KEYS.accessToken, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.mercadopago.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t168] the error names of Mercado Pago first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'unauthorized'), PaymentAuthenticationError],
      [errorOf(403, 'forbidden'), PaymentAuthenticationError],
      [errorOf(404, 'not_found'), PaymentNotFoundError],
      [errorOf(400, 'bad_request'), PaymentRejectedError],
      [errorOf(409, 'conflict'), PaymentConflictError],
      [errorOf(429, 'too_many_requests'), PaymentQuotaError],
      [errorOf(500, 'internal_error'), PaymentProviderError],
      [errorOf(503, 'service_unavailable'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: 1 } });
    await assert.rejects(payment.get('1'), PaymentProviderError);
  });

  test('[payment-t169] a server nothing listens on, and an empty token', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('1'), PaymentUnavailableError);
    const wrong = PaymentMercadopago.named('wrong').configure({ accessToken: ' ' }).attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.mercadopago.missing-token',
    );
  });

  test("[payment-t170] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(400, 'cc_rejected_insufficient_amount'));
    const e = await testTool.rejectionOf(payment.get('1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'cc_rejected_insufficient_amount');
  });
});

describe('package', () => {
  test('[payment-t171] the config and the default address', () => {
    assert.equal(PAYMENT_MERCADOPAGO_CONFIG, 'leyyo.payment.mercadopago.PaymentMercadopagoConfig');
    assert.equal(PAYMENT_MERCADOPAGO_BASE_URL, 'https://api.mercadopago.com');
    assert.equal(typeof PaymentMercadopagoConfig, 'function');
  });
});
