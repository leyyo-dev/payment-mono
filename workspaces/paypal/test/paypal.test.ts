import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentDeclinedError,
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
  PAYMENT_PAYPAL_BASE_URL,
  PAYMENT_PAYPAL_CONFIG,
  PAYMENT_PAYPAL_SANDBOX_URL,
  PaymentPaypal,
  PaymentPaypalConfig,
  type PaymentPaypalOptions,
} from '@leyyo/payment-paypal';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CAPTURED,
  errorOf,
  KEYS,
  notificationOf,
  ORDER_ID,
  orderOf,
  PAYMENTS,
} from './paypal-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A PayPal connection to the fake, open. */
async function connected(extra: Partial<PaymentPaypalOptions> = {}): Promise<PaymentPaypal> {
  attachFetch();
  const payment = PaymentPaypal.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`, without the token's. */
function since(before: number): ReturnType<typeof api.requests> {
  return api
    .requests()
    .slice(before)
    .filter((r) => r.path !== '/v1/oauth2/token');
}

describe('requests', () => {
  test('[payment-t195] a checkout is an order: the token, PayPal-Request-Id, the approval page', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      customer: { email: 'rider@velo.example' },
      locale: 'en-US',
      capture: 'manual',
      idempotencyKey: 'order-1001',
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 400 },
        { name: 'Helmet', quantity: 1, unitAmount: 250 },
      ],
    });
    const all = api.requests().slice(before);
    const token = all.find((r) => r.path === '/v1/oauth2/token');
    const basic = Buffer.from(`${KEYS.clientId}:${KEYS.clientSecret}`).toString('base64');
    assert.equal(token?.headers.authorization, `Basic ${basic}`);
    const [request] = since(before);
    assert.equal(request?.path, '/v2/checkout/orders');
    assert.equal(request.headers.authorization, 'Bearer A21-velo');
    assert.equal(request.headers['paypal-request-id'], 'order-1001');
    assert.equal(request.headers['prefer'], 'return=representation');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      intent: 'AUTHORIZE',
      purchase_units: [
        {
          custom_id: 'R-1001',
          description: 'Bike rental',
          amount: {
            currency_code: 'EUR',
            value: '10.50',
            breakdown: { item_total: { currency_code: 'EUR', value: '10.50' } },
          },
          items: [
            {
              name: 'City bike',
              quantity: '2',
              unit_amount: { currency_code: 'EUR', value: '4.00' },
              sku: 'bike',
            },
            { name: 'Helmet', quantity: '1', unit_amount: { currency_code: 'EUR', value: '2.50' } },
          ],
        },
      ],
      payment_source: {
        paypal: {
          email_address: 'rider@velo.example',
          experience_context: {
            return_url: 'https://velo.example/done',
            cancel_url: 'https://velo.example/cancel',
            locale: 'en-US',
            user_action: 'PAY_NOW',
          },
        },
      },
    });
    assert.ok(checkout.url.startsWith('https://www.sandbox.paypal.com/checkoutnow'));
    assert.equal(checkout.paymentId, checkout.id);
  });

  test('[payment-t196] HUF without decimals; currencies PayPal does not take are refused', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.checkout({
      amount: { value: 150000, currency: 'HUF' },
      reference: 'R-2',
      returnUrl: 'https://velo.example/r',
    });
    const [request] = since(before);
    const unit = (request?.body as { purchase_units: { amount: unknown }[] }).purchase_units[0];
    testMatch.same(unit?.amount, { currency_code: 'HUF', value: '1500' });
    for (const [amount, field] of [
      [{ value: 150050, currency: 'HUF' }, 'amount'],
      [{ value: 1050, currency: 'TRY' }, 'currency'],
    ] as const) {
      const e = await testTool.rejectionOf(
        payment.checkout({ amount, reference: 'R-3', returnUrl: 'https://velo.example/r' }),
      );
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], field);
    }
  });

  test('[payment-t197] capture: an approved AUTHORIZE order is authorized, then its authorization captured', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    // A partial capture reads the order's currency first, then the driver reads it again.
    api.next.push(orderOf(ORDER_ID, 'APPROVED'));
    api.next.push(orderOf(ORDER_ID, 'APPROVED'));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, { authorizations: PAYMENTS.authorizations }));
    const before = api.requests().length;
    const captured = await payment.capture({
      paymentId: ORDER_ID,
      amount: { value: 900, currency: 'EUR' },
      idempotencyKey: 'cap-1',
    });
    const [currencyRead, read, authorize, capture] = since(before);
    assert.equal(currencyRead?.method, 'GET');
    assert.equal(read?.method, 'GET');
    assert.equal(authorize?.path, `/v2/checkout/orders/${ORDER_ID}/authorize`);
    assert.equal(authorize.headers['paypal-request-id'], 'cap-1-authorize');
    assert.equal(capture?.path, '/v2/payments/authorizations/0AW2184448108334S/capture');
    testMatch.same(capture.body, {
      final_capture: true,
      amount: { currency_code: 'EUR', value: '9.00' },
    });
    assert.equal(captured.status, 'succeeded');
  });

  test('[payment-t198] capture of a CAPTURE order is in full; a part is refused', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    const before = api.requests().length;
    await payment.capture({ paymentId: ORDER_ID });
    const [, capture] = since(before);
    assert.equal(capture?.path, `/v2/checkout/orders/${ORDER_ID}/capture`);
    // The order's currency is read first, then the driver reads it again.
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    const e = await testTool.rejectionOf(
      payment.capture({ paymentId: ORDER_ID, amount: { value: 100, currency: 'EUR' } }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'amount');
    api.next.push(orderOf(ORDER_ID, 'PAYER_ACTION_REQUIRED', { intent: 'CAPTURE' }));
    await assert.rejects(payment.capture({ paymentId: ORDER_ID }), PaymentRejectedError);
  });

  test('[payment-t320] a capture again of a captured order answers its capture, not a refusal', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const captures = [
      { id: 'C-1', status: 'COMPLETED', amount: { currency_code: 'EUR', value: '10.50' } },
    ];
    // An order of intent CAPTURE captured by the first call, whose answer was lost.
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', { intent: 'CAPTURE' }, { captures }));
    let before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: ORDER_ID, idempotencyKey: 'cap-2' }), {
      status: 'succeeded',
      capturedAmount: { value: 1050 },
    });
    // Read only: nothing is captured twice.
    assert.deepEqual(
      since(before).map((r) => r.method),
      ['GET'],
    );
    // An order of intent AUTHORIZE whose authorization was captured.
    const authorized = {
      authorizations: [
        { id: 'A-1', status: 'CAPTURED', amount: { currency_code: 'EUR', value: '10.50' } },
      ],
      captures,
    };
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: ORDER_ID }), { status: 'succeeded' });
    // The same amount again (the order's currency is read first).
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    testMatch.like(
      await payment.capture({ paymentId: ORDER_ID, amount: { value: 1050, currency: 'EUR' } }),
      { status: 'succeeded', capturedAmount: { value: 1050 } },
    );
    assert.equal(since(before).filter((r) => r.method === 'POST').length, 0);
    // Another amount is another capture: refused, never answered as done.
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    await assert.rejects(
      payment.capture({ paymentId: ORDER_ID, amount: { value: 900, currency: 'EUR' } }),
      PaymentRejectedError,
    );
    // A declined capture is no capture.
    api.next.push(
      orderOf(
        ORDER_ID,
        'COMPLETED',
        { intent: 'CAPTURE' },
        { captures: [{ id: 'C-2', status: 'DECLINED' }] },
      ),
    );
    await assert.rejects(payment.capture({ paymentId: ORDER_ID }), PaymentRejectedError);
  });

  test('[payment-t199] cancel voids the authorization; refund refunds the capture with its note', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.cancel({ paymentId: ORDER_ID });
    const refund = await payment.refund({
      paymentId: ORDER_ID,
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged bike',
      reference: 'RF-1',
    });
    const paths = since(before).map((r) => `${r.method} ${r.path}`);
    testMatch.same(paths, [
      `GET /v2/checkout/orders/${ORDER_ID}`,
      'POST /v2/payments/authorizations/0AW2184448108334S/void',
      `GET /v2/checkout/orders/${ORDER_ID}`,
      // A partial refund reads the order's currency first.
      `GET /v2/checkout/orders/${ORDER_ID}`,
      `GET /v2/checkout/orders/${ORDER_ID}`,
      'POST /v2/payments/captures/2GG279541U471931P/refund',
    ]);
    testMatch.same(since(before).at(-1)?.body, {
      amount: { currency_code: 'EUR', value: '3.00' },
      note_to_payer: 'damaged bike',
      invoice_id: 'RF-1',
    });
    testMatch.like(refund, { status: 'succeeded', paymentId: ORDER_ID, amount: { value: 300 } });
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    await assert.rejects(payment.cancel({ paymentId: ORDER_ID }), PaymentRejectedError);
    const long = await testTool.rejectionOf(
      payment.refund({ paymentId: ORDER_ID, reason: 'x'.repeat(256) }),
    );
    assert.ok(long instanceof PaymentInvalidError);
  });

  test('[payment-t200] statuses of an order, its captures and refunds', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const refunds = (value: string): Record<string, unknown> => ({
      captures: [
        {
          id: 'C1',
          status: 'PARTIALLY_REFUNDED',
          amount: { currency_code: 'EUR', value: '10.50' },
        },
      ],
      refunds: [{ id: 'R1', status: 'COMPLETED', amount: { currency_code: 'EUR', value } }],
    });
    const cases: [ReturnType<typeof orderOf>, Record<string, unknown>][] = [
      [
        orderOf(ORDER_ID, 'PAYER_ACTION_REQUIRED'),
        { status: 'requires-action', action: { kind: 'redirect' } },
      ],
      [orderOf(ORDER_ID, 'APPROVED'), { status: 'authorized' }],
      [orderOf(ORDER_ID, 'VOIDED'), { status: 'canceled' }],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, { authorizations: [{ id: 'A', status: 'EXPIRED' }] }),
        { status: 'expired' },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, { captures: [{ id: 'C', status: 'DECLINED' }] }),
        { status: 'failed' },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, refunds('1.00')),
        { status: 'partially-refunded', refundedAmount: { value: 100 } },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, refunds('10.50')),
        { status: 'refunded', capturedAmount: { value: 1050 } },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get(ORDER_ID);
      assert.equal(read.reference, 'R-1001');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t201] PayPal confirms the event, sent back as it came', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const notification = notificationOf(CAPTURED);
    const [event] = await payment.verify(notification);
    testMatch.like(event, {
      id: CAPTURED.id,
      type: 'PAYMENT.CAPTURE.COMPLETED',
      paymentId: ORDER_ID,
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const [request] = since(before);
    assert.equal(request?.path, '/v1/notifications/verify-webhook-signature');
    assert.ok(request.text.endsWith(`"webhook_event":${String(notification.body)}}`));
    testMatch.like(request.body, { auth_algo: 'SHA256withRSA', webhook_id: KEYS.webhookId });
    const [order] = await payment.verify(
      notificationOf({
        id: 'WH-2',
        event_type: 'CHECKOUT.ORDER.APPROVED',
        resource: orderOf(ORDER_ID, 'APPROVED').body,
      }),
    );
    testMatch.like(order, { paymentId: ORDER_ID, status: 'authorized', reference: 'R-1001' });
  });

  test('[payment-t202] a missing header, a body that is no JSON, a FAILURE and no webhook id', async () => {
    const payment = await connected();
    const valid = notificationOf(CAPTURED);
    const headers = { ...valid.headers, 'PAYPAL-TRANSMISSION-SIG': undefined };
    await assert.rejects(payment.verify({ ...valid, headers }), PaymentSignatureError);
    await assert.rejects(payment.verify({ ...valid, body: 'not json' }), PaymentSignatureError);
    await assert.rejects(
      payment.verify({ ...valid, body: String(valid.body).replace('10.50', '99.50') }),
      PaymentSignatureError,
    );
    const none = PaymentPaypal.named('none')
      .configure({ clientId: KEYS.clientId, clientSecret: KEYS.clientSecret, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.paypal.missing-webhook-id',
    );
  });
});

describe('errors', () => {
  test('[payment-t203] the issues and names of PayPal first, then the status', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'AUTHENTICATION_FAILURE'), PaymentAuthenticationError],
      [errorOf(403, 'NOT_AUTHORIZED', 'PERMISSION_DENIED'), PaymentAuthenticationError],
      [errorOf(422, 'UNPROCESSABLE_ENTITY', 'INSTRUMENT_DECLINED'), PaymentDeclinedError],
      [errorOf(422, 'UNPROCESSABLE_ENTITY', 'ORDER_ALREADY_CAPTURED'), PaymentRejectedError],
      [errorOf(404, 'RESOURCE_NOT_FOUND'), PaymentNotFoundError],
      [errorOf(429, 'RATE_LIMIT_REACHED'), PaymentQuotaError],
      [errorOf(500, 'INTERNAL_SERVER_ERROR'), PaymentProviderError],
      [errorOf(503, 'SERVICE_UNAVAILABLE'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get(ORDER_ID));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: ORDER_ID } });
    await assert.rejects(payment.get(ORDER_ID), PaymentProviderError);
  });

  test('[payment-t204] a refused token, a server nothing listens on, missing credentials', async () => {
    const payment = await connected();
    api.next.push({ status: 401, body: { error: 'invalid_client', error_description: 'fake' } });
    await assert.rejects(payment.get(ORDER_ID), PaymentAuthenticationError);
    const away = PaymentPaypal.named('away')
      .configure({ ...KEYS, baseUrl: 'http://127.0.0.1:9' })
      .attach();
    await away.connect();
    await assert.rejects(away.get(ORDER_ID), PaymentUnavailableError);
    const none = PaymentPaypal.named('none')
      .configure({ clientId: 'x', clientSecret: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.paypal.missing-credentials',
    );
  });

  test("[payment-t205] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    api.next.push(errorOf(422, 'UNPROCESSABLE_ENTITY', 'INSTRUMENT_DECLINED'));
    const e = await testTool.rejectionOf(payment.get(ORDER_ID));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'INSTRUMENT_DECLINED');
  });
});

describe('package', () => {
  test('[payment-t206] the config and the addresses', () => {
    assert.equal(PAYMENT_PAYPAL_CONFIG, 'leyyo.payment.paypal.PaymentPaypalConfig');
    assert.equal(PAYMENT_PAYPAL_BASE_URL, 'https://api-m.paypal.com');
    assert.equal(PAYMENT_PAYPAL_SANDBOX_URL, 'https://api-m.sandbox.paypal.com');
    assert.equal(typeof PaymentPaypalConfig, 'function');
  });
});
