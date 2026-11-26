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
  PAYMENT_RAZORPAY_BASE_URL,
  PAYMENT_RAZORPAY_CONFIG,
  PaymentRazorpay,
  PaymentRazorpayConfig,
  type PaymentRazorpayOptions,
} from '@leyyo/payment-razorpay';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, CAPTURED, errorOf, KEYS, notificationOf, paymentOf } from './razorpay-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Razorpay connection to the fake, open. */
async function connected(extra: Partial<PaymentRazorpayOptions> = {}): Promise<PaymentRazorpay> {
  attachFetch();
  const payment = PaymentRazorpay.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = {
  amount: { value: 50000, currency: 'INR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/done',
};

describe('requests', () => {
  test('[payment-t221] a Payment Link: JSON, Basic of the key, the reference and the notes', async () => {
    const before = api.requests().length;
    const payment = await connected();
    assert.equal(api.requests().length, before);
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const checkout = await payment.checkout({
      ...ORDER,
      description: 'Bike rental',
      customer: { name: 'Deniz Rider', email: 'rider@velo.example', phone: '+919000090000' },
      metadata: { channel: 'web' },
      expiresAt,
      locale: 'en',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v1/payment_links');
    const basic = Buffer.from(`${KEYS.keyId}:${KEYS.keySecret}`).toString('base64');
    assert.equal(request.headers.authorization, `Basic ${basic}`);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      amount: 50000,
      currency: 'INR',
      description: 'Bike rental',
      reference_id: 'R-1001',
      customer: { name: 'Deniz Rider', email: 'rider@velo.example', contact: '+919000090000' },
      notify: { sms: false, email: false },
      callback_url: 'https://velo.example/done',
      callback_method: 'get',
      expire_by: Math.floor(expiresAt.getTime() / 1000),
      notes: { channel: 'web', reference: 'R-1001' },
    });
    assert.ok(checkout.id.startsWith('plink_'));
    assert.ok(checkout.url.startsWith('https://rzp.io/'));
  });

  test('[payment-t222] refused before the call: a cancel page, a manual capture, a long reference, crowded notes', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Parameters<PaymentRazorpay['checkout']>[0]][] = [
      ['cancel-url', { ...ORDER, cancelUrl: 'https://velo.example/c' }],
      ['capture', { ...ORDER, capture: 'manual' }],
      ['reference', { ...ORDER, reference: 'R'.repeat(41) }],
      ['metadata', { ...ORDER, metadata: { reference: 'x' } }],
      ['metadata', { ...ORDER, metadata: { long: 'x'.repeat(257) } }],
      ['expires-at', { ...ORDER, expiresAt: new Date(Date.now() + 60_000) }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.checkout(request));
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: 'pay_1', idempotencyKey: 'short' }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'idempotency-key');
    assert.equal(api.requests().length, before);
  });

  test('[payment-t223] a capture reads the amount first; a refund carries X-Refund-Idempotency', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: 'pay_7' }), { status: 'succeeded' });
    const refund = await payment.refund({
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'INR' },
      reason: 'damaged bike',
      reference: 'RF-1',
      idempotencyKey: 'refund-0001',
    });
    // A partial refund reads the payment's currency first.
    const [get, capture, refundRead, refunded] = api.requests().slice(before);
    assert.equal(refundRead?.path, '/v1/payments/pay_7');
    assert.equal(get?.method, 'GET');
    assert.equal(get.path, '/v1/payments/pay_7');
    assert.equal(capture?.path, '/v1/payments/pay_7/capture');
    testMatch.same(capture.body, { amount: 1050, currency: 'INR' });
    assert.equal(refunded?.path, '/v1/payments/pay_7/refund');
    assert.equal(refunded.headers['x-refund-idempotency'], 'refund-0001');
    testMatch.same(refunded.body, {
      amount: 300,
      receipt: 'RF-1',
      notes: { reason: 'damaged bike' },
    });
    testMatch.like(refund, {
      id: 'rfnd_3',
      status: 'succeeded',
      amount: { value: 300, currency: 'INR' },
    });
  });

  test('[payment-t224] statuses of a payment and its refunds', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [paymentOf('pay_1', 'created'), { status: 'requires-action' }],
      [paymentOf('pay_1', 'authorized'), { status: 'authorized', reference: 'R-1001' }],
      [paymentOf('pay_1', 'captured'), { status: 'succeeded', capturedAmount: { value: 1050 } }],
      [paymentOf('pay_1', 'captured', { amount_refunded: 50 }), { status: 'partially-refunded' }],
      [paymentOf('pay_1', 'refunded', { amount_refunded: 1050 }), { status: 'refunded' }],
      [
        paymentOf('pay_1', 'failed', { error_reason: 'incorrect_otp' }),
        { status: 'failed', failure: 'incorrect_otp' },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('pay_1');
      assert.equal(read.id, 'pay_1');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t225] a signed event of a payment, of a refund and of a Payment Link', async () => {
    const payment = await connected();
    const [captured] = await payment.verify(notificationOf(CAPTURED));
    testMatch.like(captured, {
      id: 'evt_velo_1',
      type: 'payment.captured',
      paymentId: 'pay_1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'INR' },
      reference: 'R-1001',
    });
    assert.equal(captured?.occurredAt?.getTime(), 1_700_000_000_000);
    const [link] = await payment.verify(
      notificationOf({
        event: 'payment_link.paid',
        payload: {
          payment_link: {
            entity: {
              id: 'plink_1',
              reference_id: 'R-1002',
              status: 'paid',
              amount: 500,
              currency: 'INR',
            },
          },
          payment: { entity: { ...CAPTURED.payload.payment.entity, id: 'pay_2', amount: 500 } },
        },
      }),
    );
    testMatch.like(link, {
      checkoutId: 'plink_1',
      paymentId: 'pay_2',
      reference: 'R-1002',
      status: 'succeeded',
    });
    const [refund] = await payment.verify(
      notificationOf({
        event: 'refund.processed',
        payload: {
          refund: {
            entity: {
              id: 'rfnd_1',
              payment_id: 'pay_1',
              amount: 50,
              currency: 'INR',
              status: 'processed',
            },
          },
        },
      }),
    );
    testMatch.like(refund, { refundId: 'rfnd_1', amount: { value: 50 } });
  });

  test('[payment-t226] a wrong secret, a missing header and no secret configured', async () => {
    const payment = await connected();
    await assert.rejects(payment.verify(notificationOf(CAPTURED, 'other')), PaymentSignatureError);
    await assert.rejects(payment.verify({ headers: {}, body: '{}' }), PaymentSignatureError);
    const none = PaymentRazorpay.named('none')
      .configure({ keyId: KEYS.keyId, keySecret: KEYS.keySecret, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf(CAPTURED))),
      'leyyo.payment.razorpay.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t227] the description of a missing id first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401), PaymentAuthenticationError],
      [errorOf(400, 'The id provided does not exist'), PaymentNotFoundError],
      [errorOf(400, 'The payment has already been refunded fully'), PaymentRejectedError],
      [errorOf(409), PaymentConflictError],
      [errorOf(429), PaymentQuotaError],
      [errorOf(500), PaymentProviderError],
      [errorOf(503), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('pay_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { entity: 'payment' } });
    await assert.rejects(payment.get('pay_1'), PaymentProviderError);
  });

  test('[payment-t228] a server nothing listens on, and a key that is no Razorpay key', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('pay_1'), PaymentUnavailableError);
    const wrong = PaymentRazorpay.named('wrong')
      .configure({ keyId: 'velo', keySecret: 's' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.razorpay.missing-key',
    );
  });

  test("[payment-t229] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push({
      status: 400,
      body: { error: { code: 'BAD_REQUEST_ERROR', description: 'fake' } },
    });
    const e = await testTool.rejectionOf(payment.get('pay_1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'BAD_REQUEST_ERROR');
  });
});

describe('package', () => {
  test('[payment-t230] the config and the default address', () => {
    assert.equal(PAYMENT_RAZORPAY_CONFIG, 'leyyo.payment.razorpay.PaymentRazorpayConfig');
    assert.equal(PAYMENT_RAZORPAY_BASE_URL, 'https://api.razorpay.com');
    assert.equal(typeof PaymentRazorpayConfig, 'function');
  });
});
