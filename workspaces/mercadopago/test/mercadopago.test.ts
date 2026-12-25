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
  PaymentOutcomeUnknownError,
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
import { answerOf, cardOf, errorOf, KEYS, notificationOf, paymentOf } from './mercadopago-api.ts';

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

/** Mercado Pago's answer for the chargeback of the tests. */
const CHARGEBACK = { status: 200, body: { id: '217000061307271123', payments: [81034165129] } };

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

describe('saved customers and methods', () => {
  test('[payment-t475] a customer with its e-mail address and no key; a taken address is a conflict; deleting deletes its cards first', async () => {
    const payment = await connected({ identificationType: 'CPF' });
    const before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'C-1',
        email: 'rider@velo.example',
        name: 'Deniz Rider',
        nationalId: '19119119100',
      },
      idempotencyKey: 'customer-1',
    });
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /v1/customers');
    // Mercado Pago lists no idempotency key for its customers.
    assert.equal(request?.headers['x-idempotency-key'], undefined);
    testMatch.same(request?.body, {
      email: 'rider@velo.example',
      first_name: 'Deniz Rider',
      identification: { type: 'CPF', number: '19119119100' },
    });
    // Its customer has no field for the application's own id.
    testMatch.same(saved, { id: saved.id });
    const sent = api.requests().length;
    const e = await testTool.rejectionOf(payment.saveCustomer({ customer: { id: 'C-2' } }));
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
    assert.equal(api.requests().length, sent);
    api.next.push({
      status: 400,
      body: {
        message: 'the customer already exist',
        error: 'bad_request',
        status: 400,
        cause: [{ code: '101', description: 'the customer already exist' }],
      },
    });
    const taken = await testTool.rejectionOf(
      payment.saveCustomer({ customer: { email: 'rider@velo.example' } }),
    );
    assert.ok(taken instanceof PaymentConflictError, String(taken));
    assert.equal(taken.params['idempotencyKey'], undefined);
    api.next.push({ status: 201, body: {} });
    await assert.rejects(
      payment.saveCustomer({ customer: { email: 'rider@velo.example' } }),
      PaymentOutcomeUnknownError,
    );
    const first = await payment.saveMethod({ customerId: saved.id, paymentMethod: 'velotoken1' });
    const second = await payment.saveMethod({ customerId: saved.id, paymentMethod: 'velotoken2' });
    const start = api.requests().length;
    await payment.deleteCustomer(saved.id);
    testMatch.same(
      api
        .requests()
        .slice(start)
        .map((r) => `${r.method} ${r.path}`),
      [
        `GET /v1/customers/${saved.id}/cards`,
        `DELETE /v1/customers/${saved.id}/cards/${first.id}`,
        `DELETE /v1/customers/${saved.id}/cards/${second.id}`,
        `DELETE /v1/customers/${saved.id}`,
      ],
    );
  });

  test('[payment-t476] a card of a customer from a card token, listed, deleted below its customer; paid with a new token and the customer as the payer', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveMethod({ customerId: '77-velo', paymentMethod: 'velotoken' });
    const [request] = api.requests().slice(before);
    assert.equal(
      `${String(request?.method)} ${String(request?.path)}`,
      'POST /v1/customers/77-velo/cards',
    );
    assert.equal(request?.headers['x-idempotency-key'], undefined);
    testMatch.same(request?.body, { token: 'velotoken' });
    // Never more of the card than a receipt shows.
    testMatch.same(saved, {
      id: saved.id,
      customerId: '77-velo',
      kind: 'credit_card',
      brand: 'master',
      last4: '5682',
      expiryMonth: 11,
      expiryYear: 2030,
    });
    // The id and the digits come as numbers in Mercado Pago's own example of this answer.
    api.next.push({
      status: 200,
      body: cardOf('x', '77-velo', { id: 1562188766852, last_four_digits: 82 }),
    });
    const numeric = await payment.saveMethod({ customerId: '77-velo', paymentMethod: 'velotoken' });
    testMatch.like(numeric, { id: '1562188766852', last4: '0082' });
    const sent = api.requests().length;
    for (const paymentMethod of ['4235647728025682', 'visa:velotoken', '4235 6477 2802 5682']) {
      const e = await testTool.rejectionOf(
        payment.saveMethod({ customerId: '77-velo', paymentMethod }),
      );
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], 'payment-method');
    }
    const orphan = await testTool.rejectionOf(payment.deleteMethod({ methodId: saved.id }));
    assert.ok(orphan instanceof PaymentInvalidError, String(orphan));
    assert.equal(orphan.params['field'], 'customer-id');
    assert.equal(api.requests().length, sent);
    api.next.push({ status: 201, body: {} });
    await assert.rejects(
      payment.saveMethod({ customerId: '77-velo', paymentMethod: 'velotoken' }),
      PaymentOutcomeUnknownError,
    );
    const listed = await payment.listMethods('77-velo');
    assert.equal(api.requests().at(-1)?.path, '/v1/customers/77-velo/cards');
    testMatch.same(
      listed.map((i) => i.id),
      [saved.id],
    );
    // The card form makes a new token from the saved card and the security code typed again.
    await payment.create({ ...ORDER, paymentMethod: 'master:velonewtoken', customerId: '77-velo' });
    testMatch.like(api.requests().at(-1)?.body, {
      token: 'velonewtoken',
      payment_method_id: 'master',
      payer: { type: 'customer', id: '77-velo' },
    });
    // The id of a saved card alone is no token.
    const bare = await testTool.rejectionOf(
      payment.create({ ...ORDER, paymentMethod: saved.id, customerId: '77-velo' }),
    );
    assert.ok(bare instanceof PaymentInvalidError, String(bare));
    assert.equal(bare.params['field'], 'payment-method');
    await payment.deleteMethod({ methodId: saved.id, customerId: '77-velo' });
    const last = api.requests().at(-1);
    assert.equal(
      `${String(last?.method)} ${String(last?.path)}`,
      `DELETE /v1/customers/77-velo/cards/${saved.id}`,
    );
    testMatch.same(await payment.listMethods('77-velo'), []);
    api.next.push(errorOf(404, 'not_found'));
    await assert.rejects(
      payment.deleteMethod({ methodId: '1', customerId: '77-velo' }),
      PaymentNotFoundError,
    );
  });

  test('[payment-t477] a national id goes as the identification type of the option, and nowhere without it', async () => {
    const typed = await connected({ identificationType: 'CPF' });
    const customer = {
      email: 'rider@velo.example',
      name: 'Deniz Rider',
      nationalId: '19119119100',
    };
    await typed.create({ ...ORDER, customer, paymentMethod: 'visa:velotoken' });
    testMatch.like(api.requests().at(-1)?.body, {
      payer: {
        email: 'rider@velo.example',
        identification: { type: 'CPF', number: '19119119100' },
      },
    });
    await typed.checkout({ ...ORDER, customer, returnUrl: 'https://velo.example/done' });
    testMatch.like(api.requests().at(-1)?.body, {
      payer: { identification: { type: 'CPF', number: '19119119100' } },
    });
    payments.$testReset();
    const plain = await connected();
    await plain.create({ ...ORDER, customer, paymentMethod: 'visa:velotoken' });
    testMatch.same((api.requests().at(-1)?.body as { payer?: unknown }).payer, {
      email: 'rider@velo.example',
    });
    payments.$testReset();
    const wrong = await connected({ identificationType: 'C P F' });
    const sent = api.requests().length;
    const e = await testTool.rejectionOf(
      wrong.create({ ...ORDER, customer, paymentMethod: 'visa:velotoken' }),
    );
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
    assert.equal(api.requests().length, sent);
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

  test('[payment-t482] a notification of a chargeback names the dispute by its exact id and its payment, never a status', async () => {
    const payment = await connected();
    // The body of Mercado Pago's own example, with the id as a number of 18 digits.
    const id = '217000061307271123';
    const body = `{"actions":["changed_case_status"],"api_version":"v1","application_id":9007201037432480,"data":{"checkout":"PRO","date_updated":"0001-01-01T00:00:00Z","id":${id},"payment_id":81034165129,"product_id":"BC32A57TRPP001U8NHHG","site_id":"MLA","transaction_intent_id":""},"date_created":"2024-07-02T22:03:24-04:00","id":114544942708,"live_mode":true,"type":"topic_chargebacks_wh","user_id":425424311,"version":1720427447}`;
    const signed = notificationOf(id);
    api.next.push(CHARGEBACK);
    const events = await payment.verify({
      headers: signed.headers,
      body,
      query: { 'data.id': id, type: 'topic_chargebacks_wh' },
    });
    testMatch.same(events, [
      {
        id: '114544942708',
        type: 'changed_case_status',
        occurredAt: new Date('2024-07-02T22:03:24-04:00'),
        disputeId: id,
        paymentId: '81034165129',
      },
    ]);
    assert.equal(api.requests().at(-1)?.path, `/v1/chargebacks/${id}`);
    // Without a query the id still comes whole from the body.
    api.next.push(CHARGEBACK);
    const [alone] = await payment.verify({ headers: signed.headers, body });
    assert.equal(alone?.disputeId, id);
    // A body that names another chargeback than the signed one is refused.
    await assert.rejects(
      payment.verify({
        headers: signed.headers,
        body: body.replace(id, '217000061307271124'),
        query: { 'data.id': id, type: 'topic_chargebacks_wh' },
      }),
      PaymentSignatureError,
    );
  });

  test('[payment-t573] the payment of a chargeback is read from the API, never taken from the body, which is not signed', async () => {
    const payment = await connected();
    const id = '217000061307271123';
    const signed = notificationOf(id);
    const query = { 'data.id': id, type: 'topic_chargebacks_wh' };
    // The headers of a real notification with the payment of somebody else in the body.
    const body = `{"id":1,"type":"topic_chargebacks_wh","data":{"id":${id},"payment_id":999999}}`;
    api.next.push(CHARGEBACK);
    const [event] = await payment.verify({ headers: signed.headers, body, query });
    testMatch.like(event, { disputeId: id, paymentId: '81034165129' });
    // A cart has several payments: one event for each.
    api.next.push({ status: 200, body: { id, payments: [1, 2] } });
    const events = await payment.verify({ headers: signed.headers, body, query });
    testMatch.same(
      events.map((e) => e.paymentId),
      ['1', '2'],
    );
    // Each with an id of its own, the same at a repeat: a receiver drops an id it saw.
    testMatch.same(
      events.map((e) => e.id),
      ['1:1', '1:2'],
    );
    // An id that is no chargeback of the account makes no event.
    api.next.push(errorOf(404, 'not_found'));
    await assert.rejects(
      payment.verify({ headers: signed.headers, body, query }),
      PaymentNotFoundError,
    );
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

describe('a change made, its read after it failed', () => {
  test('[payment-t561] a refund made whose currency cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    api.next.push(
      { status: 201, body: { id: 1, payment_id: 77, amount: 10.5, status: 'approved' } },
      errorOf(429, 'too_many_requests'),
    );
    const e = await testTool.rejectionOf(payment.refund({ paymentId: '77' }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'not-read-back');
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t586] a delete whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [() => payment.deleteCustomer('1-cus')]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});
