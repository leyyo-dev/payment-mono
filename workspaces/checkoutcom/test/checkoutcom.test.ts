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
  PAYMENT_CHECKOUTCOM_CONFIG,
  PaymentCheckoutcom,
  PaymentCheckoutcomConfig,
  type PaymentCheckoutcomOptions,
} from '@leyyo/payment-checkoutcom';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CAPTURED,
  CUSTOMER,
  errorOf,
  KEYS,
  notificationOf,
  paymentOf,
} from './checkoutcom-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Checkout.com connection to the fake, open. */
async function connected(
  extra: Partial<PaymentCheckoutcomOptions> = {},
): Promise<PaymentCheckoutcom> {
  attachFetch();
  const payment = PaymentCheckoutcom.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t119] a payment with a token: JSON, the key as Bearer, the idempotency key', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental',
      customer: { email: 'rider@velo.example' },
      metadata: { channel: 'web' },
      capture: 'manual',
      paymentMethod: 'tok_velotest',
      returnUrl: 'https://velo.example/done',
      idempotencyKey: 'order-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/payments');
    assert.equal(request.headers.authorization, 'Bearer sk_sbox_velo');
    assert.equal(request.headers['cko-idempotency-key'], 'order-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      source: { type: 'token', token: 'tok_velotest' },
      amount: 1050,
      currency: 'EUR',
      reference: 'R-1001',
      description: 'Bike rental',
      processing_channel_id: 'pc_velo',
      metadata: { channel: 'web' },
      customer: { email: 'rider@velo.example' },
      capture: false,
      success_url: 'https://velo.example/done',
      failure_url: 'https://velo.example/done',
      '3ds': { enabled: true },
    });
    testMatch.like(made, { id: 'pay_1', status: 'authorized' });
    const stored = await payment.create({ ...ORDER, paymentMethod: 'src_velo' });
    assert.equal(stored.status, 'succeeded');
    testMatch.like(api.requests().at(-1)?.body, { source: { type: 'id', id: 'src_velo' } });
  });

  test('[payment-t120] a Hosted Payments Page with its products and pages', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const checkout = await payment.checkout({
      ...ORDER,
      customer: CUSTOMER,
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      locale: 'en-GB',
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/hosted-payments');
    testMatch.like(request.body, {
      billing: { address: { country: 'GB' } },
      products: [
        { name: 'City bike', quantity: 2, price: 300 },
        { name: 'Helmet', quantity: 1, price: 450 },
      ],
      capture: true,
      locale: 'en-GB',
      success_url: 'https://velo.example/done',
      failure_url: 'https://velo.example/cancel',
      cancel_url: 'https://velo.example/cancel',
    });
    assert.ok(checkout.url.startsWith('https://pay.sandbox.checkout.com/page/hpp_'));
  });

  test('[payment-t121] capture, void and refund are actions; the payment is read after them', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.capture({ paymentId: 'pay_7', amount: { value: 900, currency: 'EUR' } });
    await payment.cancel({ paymentId: 'pay_8' });
    const part = await payment.refund({
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'EUR' },
      reference: 'RF-1',
    });
    const full = await payment.refund({ paymentId: 'pay_7' });
    const calls = api
      .requests()
      .slice(before)
      .map((r) => `${r.method} ${r.path}`);
    testMatch.same(calls, [
      // A partial capture and a partial refund read the payment's currency first.
      'GET /payments/pay_7',
      'POST /payments/pay_7/captures',
      'GET /payments/pay_7',
      'POST /payments/pay_8/voids',
      'GET /payments/pay_8',
      'GET /payments/pay_7',
      'POST /payments/pay_7/refunds',
      'GET /payments/pay_7',
      'POST /payments/pay_7/refunds',
    ]);
    const bodies = api
      .requests()
      .slice(before)
      .map((r) => r.body);
    assert.equal(bodies.length, 9);
    testMatch.same(bodies[1], { amount: 900 });
    testMatch.same(bodies[6], { amount: 300, reference: 'RF-1' });
    // The full refund names what is left to refund.
    testMatch.same(bodies[8], { amount: 1050 });
    testMatch.like(part, { status: 'pending', amount: { value: 300, currency: 'EUR' } });
    testMatch.like(full, { status: 'pending', amount: { value: 1050, currency: 'EUR' } });
  });

  test('[payment-t122] statuses: 3-D Secure, declined, refunds', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [
        paymentOf('pay_1', 'Pending', {
          _links: { redirect: { href: 'https://3ds2-sbox.checkout.com/interceptor/x' } },
        }),
        { status: 'requires-action', action: { kind: 'redirect' } },
      ],
      [
        paymentOf('pay_1', 'Declined', { response_code: '20051' }),
        { status: 'failed', failure: '20051' },
      ],
      [paymentOf('pay_1', 'Voided'), { status: 'canceled' }],
      [
        paymentOf('pay_1', 'Partially Refunded', {
          balances: { total_captured: 1050, total_refunded: 50 },
        }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [paymentOf('pay_1', 'Expired'), { status: 'expired' }],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('pay_1');
      assert.equal(read.id, 'pay_1');
      testMatch.like(read, expected);
    }
  });

  test('[payment-t123] refused before the call: a raw value as the source, a page without a country', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: '4242424242424242' })],
      ['payment-method', payment.create(ORDER)],
      ['customer', payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/r' })],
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
  test('[payment-t124] a signed event, an upper-case signature, a wrong key', async () => {
    const payment = await connected();
    const [event] = await payment.verify(notificationOf(CAPTURED));
    testMatch.like(event, {
      id: 'evt_1',
      type: 'payment_captured',
      paymentId: 'pay_1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const valid = notificationOf(CAPTURED);
    const upper = String(valid.headers['Cko-Signature']).toUpperCase();
    assert.equal(
      (await payment.verify({ ...valid, headers: { 'cko-signature': upper } })).length,
      1,
    );
    await assert.rejects(payment.verify(notificationOf(CAPTURED, 'other')), PaymentSignatureError);
    const none = PaymentCheckoutcom.named('none')
      .configure({ secretKey: KEYS.secretKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.checkoutcom.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t125] the codes of Checkout.com first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [{ status: 401 }, PaymentAuthenticationError],
      [errorOf(404), PaymentNotFoundError],
      [errorOf(422, ['payment_not_found']), PaymentNotFoundError],
      [errorOf(409), PaymentConflictError],
      [errorOf(422, ['amount_invalid']), PaymentRejectedError],
      [errorOf(429), PaymentQuotaError],
      [errorOf(500), PaymentProviderError],
      [errorOf(502), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('pay_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: 'pay_1' } });
    await assert.rejects(payment.get('pay_1'), PaymentProviderError);
  });

  test('[payment-t126] a server nothing listens on, a public key, the hosts of the keys', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('pay_1'), PaymentUnavailableError);
    const wrong = PaymentCheckoutcom.named('wrong')
      .configure({ secretKey: 'pk_sbox_velo' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.checkoutcom.missing-key',
    );
    const sandbox = PaymentCheckoutcom.named('sandbox')
      .configure({ secretKey: 'sk_sbox_x', prefix: 'velo1' })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, 'https://velo1.api.sandbox.checkout.com');
    const live = PaymentCheckoutcom.named('live').configure({ secretKey: 'sk_x' }).attach();
    await live.connect();
    assert.equal(live.native.baseUrl, 'https://api.checkout.com');
  });

  test('[payment-t127] a key of the previous platform goes without Bearer; its sandbox key to the sandbox', async () => {
    const previous = 'sk_test_fde517a8-3f01-41ef-b4bd-4282384b0a64';
    const payment = await connected({ secretKey: previous });
    const before = api.requests().length;
    await payment.get('pay_1');
    const [request] = api.requests().slice(before);
    assert.equal(request?.headers.authorization, previous);
    // Told by the option over the key's shape.
    payments.$testReset();
    const forced = await connected({ secretKey: 'sk_sbox_velo', platform: 'previous' });
    await forced.get('pay_1');
    assert.equal(api.requests().at(-1)?.headers.authorization, 'sk_sbox_velo');
    payments.$testReset();
    const bearer = await connected({ secretKey: previous, platform: 'nas' });
    await bearer.get('pay_1');
    assert.equal(api.requests().at(-1)?.headers.authorization, `Bearer ${previous}`);
    const sandbox = PaymentCheckoutcom.named('previous-sandbox')
      .configure({ secretKey: previous })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, 'https://api.sandbox.checkout.com');
    const live = PaymentCheckoutcom.named('previous-live')
      .configure({ secretKey: 'sk_fde517a8-3f01-41ef-b4bd-4282384b0a64' })
      .attach();
    await live.connect();
    assert.equal(live.native.baseUrl, 'https://api.checkout.com');
  });

  test("[payment-t128] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(422, ['card_declined']));
    const e = await testTool.rejectionOf(payment.get('pay_1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'card_declined');
  });
});

describe('package', () => {
  test('[payment-t129] the config', () => {
    assert.equal(PAYMENT_CHECKOUTCOM_CONFIG, 'leyyo.payment.checkoutcom.PaymentCheckoutcomConfig');
    assert.equal(typeof PaymentCheckoutcomConfig, 'function');
  });
});
