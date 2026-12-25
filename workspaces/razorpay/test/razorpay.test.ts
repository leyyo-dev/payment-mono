import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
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
import {
  answerOf,
  CAPTURED,
  DISPUTED,
  disputeOf,
  errorOf,
  KEYS,
  notificationOf,
  paymentOf,
} from './razorpay-api.ts';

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
    const [get, capture, refundRead, look, refunded] = api.requests().slice(before);
    // Then, with a key of the caller's own, whether the refund was made before.
    assert.equal(look?.path, '/v1/payments/pay_7/refunds');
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
      notes: {
        reason: 'damaged bike',
        refund_key: createHash('sha256').update('refund-0001').digest('base64url').slice(0, 32),
      },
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

describe('disputes', () => {
  test('[payment-t410] a Dispute is read and mapped, by its status and its phase', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const dispute = await payment.getDispute('disp_7');
    const [request] = api.requests().slice(before);
    assert.equal(request?.method, 'GET');
    assert.equal(request.path, '/v1/disputes/disp_7');
    testMatch.same(dispute, {
      id: 'disp_7',
      paymentId: 'pay_1',
      status: 'needs-response',
      providerStatus: 'open',
      amount: { value: 1050, currency: 'INR' },
      reason: 'goods_or_services_not_received_or_partially_received',
      respondBy: new Date(1_800_000_000_000),
    });
    const cases: [string, string, string][] = [
      ['open', 'chargeback', 'needs-response'],
      ['open', 'fraud', 'needs-response'],
      ['open', 'pre_arbitration', 'needs-response'],
      ['open', 'arbitration', 'needs-response'],
      // The bank only asks about the transaction.
      ['open', 'retrieval', 'inquiry'],
      ['under_review', 'chargeback', 'under-review'],
      ['under_review', 'retrieval', 'under-review'],
      ['won', 'chargeback', 'won'],
      ['lost', 'chargeback', 'lost'],
      ['closed', 'retrieval', 'won'],
      // A status the driver does not know.
      ['something_new', 'chargeback', 'under-review'],
    ];
    for (const [status, phase, expected] of cases) {
      api.next.push(disputeOf('disp_7', status, { phase }));
      const read = await payment.getDispute('disp_7');
      assert.equal(read.status, expected, `${status} ${phase}`);
      assert.equal(read.providerStatus, status);
      // The time to answer by only while an answer is waited for.
      assert.equal(read.respondBy !== undefined, status === 'open', `${status} ${phase}`);
    }
    api.next.push(errorOf(400, 'The id provided does not exist'));
    await assert.rejects(payment.getDispute('disp_0'), PaymentNotFoundError);
    api.next.push({ status: 200, body: { entity: 'dispute' } });
    await assert.rejects(payment.getDispute('disp_7'), PaymentProviderError);
  });

  test('[payment-t411] an accepted Dispute: a POST without a body and without a key; a contest is refused', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const dispute = await payment.answerDispute({
      disputeId: 'disp_7',
      action: 'accept',
      idempotencyKey: 'dispute-0001',
    });
    const calls = api.requests().slice(before);
    testMatch.same(
      calls.map((r) => `${r.method} ${r.path}`),
      ['POST /v1/disputes/disp_7/accept'],
    );
    // Razorpay refuses an accept with anything in its body.
    assert.equal(calls[0]?.text, '');
    assert.equal(calls[0].headers['x-refund-idempotency'], undefined);
    assert.equal(calls[0].headers['idempotency-key'], undefined);
    testMatch.like(dispute, {
      id: 'disp_7',
      paymentId: 'pay_1',
      status: 'lost',
      providerStatus: 'lost',
      amount: { value: 1050, currency: 'INR' },
    });
    assert.equal(dispute.respondBy, undefined);
    // A contest needs an uploaded document: refused before the call.
    const sent = api.requests().length;
    const refused = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: 'disp_7',
        action: 'contest',
        evidence: 'The bike was handed over on the day.',
      }),
    );
    assert.ok(refused instanceof PaymentInvalidError, String(refused));
    assert.equal(refused.params['field'], 'action');
    assert.equal(api.requests().length, sent);
    // Only a refund has a key at Razorpay, so the error of an answer carries none.
    testMatch.same(payment.idempotentOperations, ['refund']);
    api.next.push(errorOf(400, 'Action not allowed when dispute is in lost status'));
    const e = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: 'disp_7',
        action: 'accept',
        idempotencyKey: 'dispute-0001',
      }),
    );
    assert.ok(e instanceof PaymentRejectedError, String(e));
    assert.equal(e.params['idempotencyKey'], undefined);
  });

  test('[payment-t412] the events of a Dispute name it, its payment and where it stands, never a payment status', async () => {
    const payment = await connected();
    const [created] = await payment.verify(notificationOf(DISPUTED));
    testMatch.same(created, {
      id: 'evt_velo_1',
      type: 'payment.dispute.created',
      occurredAt: new Date(1_700_000_100_000),
      paymentId: 'pay_1',
      disputeId: 'disp_1',
      disputeStatus: 'needs-response',
      // The disputed amount, not the payment's.
      amount: { value: 390, currency: 'INR' },
      reference: 'R-1001',
    });
    const entity = DISPUTED.payload.dispute.entity;
    const cases: [string, Record<string, unknown>, string][] = [
      ['payment.dispute.created', { status: 'open' }, 'needs-response'],
      ['payment.dispute.created', { status: 'open', phase: 'retrieval' }, 'inquiry'],
      ['payment.dispute.action_required', { status: 'open' }, 'needs-response'],
      ['payment.dispute.under_review', { status: 'under_review' }, 'under-review'],
      ['payment.dispute.won', { status: 'won' }, 'won'],
      ['payment.dispute.lost', { status: 'lost' }, 'lost'],
      ['payment.dispute.closed', { status: 'closed' }, 'won'],
    ];
    for (const [type, extra, expected] of cases) {
      const [event] = await payment.verify(
        notificationOf({
          ...DISPUTED,
          event: type,
          payload: { ...DISPUTED.payload, dispute: { entity: { ...entity, ...extra } } },
        }),
      );
      assert.equal(event?.type, type);
      assert.equal(event.disputeId, 'disp_1', type);
      assert.equal(event.paymentId, 'pay_1', type);
      assert.equal(event.disputeStatus, expected, type);
      assert.equal(event.status, undefined, type);
    }
    // Without the payment beside it, the Dispute still names its payment.
    const [alone] = await payment.verify(
      notificationOf({
        event: 'payment.dispute.lost',
        payload: { dispute: DISPUTED.payload.dispute },
      }),
    );
    testMatch.like(alone, { paymentId: 'pay_1', disputeId: 'disp_1' });
    assert.equal(alone?.reference, undefined);
    // An event of a payment names no dispute.
    const [captured] = await payment.verify(notificationOf(CAPTURED));
    assert.equal(captured?.disputeId, undefined);
    assert.equal(captured?.status, 'succeeded');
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

describe('a change that fails before it is sent', () => {
  test('[payment-t584] a capture whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [() => payment.capture({ paymentId: 'pay_7' })]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a refund asked again after Razorpay forgot its key', () => {
  test('[payment-t612] the refund of the key is answered, never made twice', async () => {
    const payment = await connected();
    const refundKey = createHash('sha256').update('refund-0007').digest('base64url').slice(0, 32);
    const own = {
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'INR' },
      idempotencyKey: 'refund-0007',
    };
    const list = (...items: object[]): { status: number; body: object } => ({
      status: 200,
      body: { entity: 'collection', count: items.length, items },
    });
    const read = paymentOf('pay_7', 'captured');
    const made = {
      id: 'rfnd_1',
      payment_id: 'pay_7',
      status: 'processed',
      amount: 300,
      currency: 'INR',
      notes: { refund_key: refundKey },
    };
    const posts = (from: number): number =>
      api
        .requests()
        .slice(from)
        .filter((r) => r.method === 'POST').length;
    const before = api.requests().length;
    api.next.push(read, list({ ...made, id: 'rfnd_0', notes: [] }, made));
    testMatch.like(await payment.refund(own), { id: 'rfnd_1', status: 'succeeded' });
    assert.equal(posts(before), 0);
    api.next.push(read, list({ ...made, status: 'failed' }));
    await payment.refund(own);
    assert.equal(posts(before), 1);
    testMatch.like(api.requests().at(-1)?.body, { notes: { refund_key: refundKey } });
    // The key with another body, sent by an older version.
    const reused = {
      status: 400,
      body: {
        error: {
          code: 'BAD_REQUEST_ERROR',
          description: 'Different request body sent for the same Idempotency Header',
        },
      },
    };
    api.next.push(read, list(), reused, list());
    const e = await testTool.rejectionOf(payment.refund(own));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
  });

  test('[payment-t631] a refund of the key is found on a later page; with another amount, or in a list too long to read, nothing is sent', async () => {
    const payment = await connected();
    const own = {
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'INR' },
      idempotencyKey: 'refund-0007',
    };
    const item = (id: string, amount: number, key: string): object => ({
      id,
      status: 'processed',
      amount,
      currency: 'INR',
      notes: { refund_key: key },
    });
    const list = (items: object[]): { status: number; body: object } => ({
      status: 200,
      body: { items },
    });
    const full = list(Array.from({ length: 100 }, () => item('rfnd_x', 100, 'other')));
    const refundKey = createHash('sha256').update('refund-0007').digest('base64url').slice(0, 32);
    const read = paymentOf('pay_7', 'captured');
    const before = api.requests().length;
    api.next.push(read, full, list([item('rfnd_1', 300, refundKey)]));
    testMatch.like(await payment.refund(own), { id: 'rfnd_1' });
    const { searchParams } = new URL(api.requests().at(-1)?.url ?? '', 'http://x');
    assert.equal(searchParams.get('skip'), '100');
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    api.next.push(read, list([item('rfnd_1', 200, refundKey)]));
    await unknown(payment.refund(own));
    api.next.push(read, ...Array.from({ length: 20 }, () => full));
    await unknown(payment.refund(own));
    assert.equal(api.next.length, 0);
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
  });
});
