import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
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
  PAYMENT_PADDLE_API_VERSION,
  PAYMENT_PADDLE_BASE_URL,
  PAYMENT_PADDLE_CONFIG,
  PAYMENT_PADDLE_SANDBOX_URL,
  PaymentPaddle,
  PaymentPaddleConfig,
  type PaymentPaddleOptions,
} from '@leyyo/payment-paddle';
import { attachFetch, useFakeApi } from './fake-api.ts';
import { answerOf, COMPLETED, errorOf, KEYS, notificationOf, transactionOf } from './paddle-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Paddle connection to the fake, open. */
async function connected(extra: Partial<PaymentPaddleOptions> = {}): Promise<PaymentPaddle> {
  attachFetch();
  const payment = PaymentPaddle.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/done',
};

describe('requests', () => {
  test('[payment-t184] a transaction of non-catalog prices: Bearer, the lines, the custom data', async () => {
    const before = api.requests().length;
    const payment = await connected({
      checkoutUrl: 'https://velo.example/pay',
      taxCategory: 'saas',
    });
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      ...ORDER,
      metadata: { channel: 'web' },
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 150, unitAmount: 3 },
      ],
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/transactions');
    assert.equal(request.headers.authorization, `Bearer ${KEYS.apiKey}`);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      items: [
        {
          quantity: 2,
          price: {
            description: 'City bike',
            name: 'City bike',
            unit_price: { amount: '300', currency_code: 'EUR' },
            tax_mode: 'internal',
            product: { name: 'City bike', tax_category: 'saas' },
          },
        },
        {
          quantity: 150,
          price: {
            description: 'Helmet',
            name: 'Helmet',
            unit_price: { amount: '3', currency_code: 'EUR' },
            tax_mode: 'internal',
            quantity: { minimum: 1, maximum: 150 },
            product: { name: 'Helmet', tax_category: 'saas' },
          },
        },
      ],
      currency_code: 'EUR',
      collection_mode: 'automatic',
      custom_data: { channel: 'web', reference: 'R-1001' },
      checkout: { url: 'https://velo.example/pay' },
    });
    testMatch.like(checkout, { id: 'txn_1', paymentId: 'txn_1' });
    assert.ok(checkout.url.includes('_ptxn=txn_1'));
  });

  test('[payment-t346] Paddle-Version pinned on every request, or the one of the options', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.checkout(ORDER);
    assert.equal(api.requests()[before]?.headers['paddle-version'], PAYMENT_PADDLE_API_VERSION);
    assert.equal(PAYMENT_PADDLE_API_VERSION, '1');
    payments.$testReset();
    const other = await connected({ apiVersion: '2' });
    await other.checkout(ORDER);
    assert.equal(api.requests().at(-1)?.headers['paddle-version'], '2');
  });

  test('[payment-t347] a catalog price (pri_) goes as price_id, a Paddle customer (ctm_) as customer_id', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.checkout({
      ...ORDER,
      customer: { id: 'ctm_01hv8wt8nffez4p2t6typn4a5j', email: 'rider@velo.example' },
      items: [
        { id: 'pri_01gsz8x8sawmvhz1pv30nge1ke', name: 'Day pass', quantity: 1, unitAmount: 750 },
        { name: 'Helmet', quantity: 1, unitAmount: 300 },
      ],
    });
    await payment.checkout({ ...ORDER, customer: { id: 'customer-42' } });
    const [catalog, own] = api.requests().slice(before);
    const body = catalog?.body as { items: unknown[]; customer_id?: string };
    testMatch.same(body.items[0], { quantity: 1, price_id: 'pri_01gsz8x8sawmvhz1pv30nge1ke' });
    testMatch.like(body.items[1], { quantity: 1, price: { name: 'Helmet' } });
    assert.equal(body.customer_id, 'ctm_01hv8wt8nffez4p2t6typn4a5j');
    assert.equal((own?.body as { customer_id?: string }).customer_id, undefined);
  });

  test('[payment-t185] refused before the call: a cancel page, an expiry, a reference in the metadata', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Parameters<PaymentPaddle['checkout']>[0]][] = [
      ['cancel-url', { ...ORDER, cancelUrl: 'https://velo.example/c' }],
      ['expires-at', { ...ORDER, expiresAt: new Date(Date.now() + 3_600_000) }],
      ['metadata', { ...ORDER, metadata: { reference: 'x' } }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.checkout(request));
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });

  test('[payment-t186] a cancel, a full refund and a partial refund over the lines', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.cancel({ paymentId: 'txn_8' }), { status: 'canceled' });
    const full = await payment.refund({ paymentId: 'txn_7', reason: 'damaged bike' });
    const part = await payment.refund({
      paymentId: 'txn_7',
      amount: { value: 700, currency: 'EUR' },
    });
    // A partial refund reads the transaction's currency first.
    const [cancel, fullRequest, currencyRead, read, partRequest] = api.requests().slice(before);
    assert.equal(currencyRead?.method, 'GET');
    assert.equal(cancel?.method, 'PATCH');
    testMatch.same(cancel.body, { status: 'canceled' });
    testMatch.same(fullRequest?.body, {
      action: 'refund',
      transaction_id: 'txn_7',
      reason: 'damaged bike',
      type: 'full',
    });
    assert.equal(read?.url, '/transactions/txn_7?include=adjustments');
    testMatch.same(partRequest?.body, {
      action: 'refund',
      transaction_id: 'txn_7',
      reason: 'refund',
      type: 'partial',
      items: [
        { item_id: 'txnitm_1', type: 'full' },
        { item_id: 'txnitm_2', type: 'partial', amount: '100' },
      ],
    });
    testMatch.like(full, { status: 'pending', amount: { value: 1050 } });
    testMatch.like(part, { status: 'pending', amount: { value: 100 } });
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: 'txn_7', amount: { value: 5000, currency: 'EUR' } }),
    );
    assert.ok(e instanceof PaymentInvalidError);
  });

  test('[payment-t187] statuses of a transaction and its approved refunds', async () => {
    const payment = await connected();
    const refund = (total: string): Record<string, unknown> => ({
      action: 'refund',
      status: 'approved',
      totals: { total },
    });
    const cases: [ReturnType<typeof transactionOf>, Record<string, unknown>][] = [
      [
        transactionOf('txn_1', 'ready'),
        { status: 'requires-action', action: { kind: 'redirect' } },
      ],
      [transactionOf('txn_1', 'billed'), { status: 'pending' }],
      [transactionOf('txn_1', 'paid'), { status: 'succeeded', reference: 'R-1001' }],
      [
        transactionOf('txn_1', 'completed', { adjustments: [refund('50')] }),
        { status: 'partially-refunded' },
      ],
      [
        transactionOf('txn_1', 'completed', { adjustments: [refund('1050')] }),
        { status: 'refunded' },
      ],
      [transactionOf('txn_1', 'past_due'), { status: 'failed' }],
      [transactionOf('txn_1', 'canceled'), { status: 'canceled' }],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('txn_1');
      assert.equal(read.id, 'txn_1');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t188] a signed transaction and a refund adjustment', async () => {
    const payment = await connected();
    const [completed] = await payment.verify(notificationOf(COMPLETED));
    assert.ok(completed !== undefined);
    testMatch.like(completed, {
      id: 'evt_1',
      type: 'transaction.completed',
      paymentId: 'txn_1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const [adjusted] = await payment.verify(
      notificationOf({
        event_id: 'evt_2',
        event_type: 'adjustment.updated',
        data: {
          id: 'adj_1',
          action: 'refund',
          status: 'approved',
          transaction_id: 'txn_1',
          currency_code: 'EUR',
          totals: { total: '50' },
        },
      }),
    );
    testMatch.like(adjusted, { refundId: 'adj_1', paymentId: 'txn_1', amount: { value: 50 } });
  });

  test('[payment-t444] a chargeback adjustment is a dispute Paddle answers itself, never a refund', async () => {
    const payment = await connected();
    const actions = [
      ['chargeback_warning', 'inquiry'],
      ['chargeback_warning_reverse', 'won'],
      ['chargeback', 'under-review'],
      ['chargeback_reverse', 'won'],
    ] as const;
    for (const [action, disputeStatus] of actions) {
      const [event] = await payment.verify(
        notificationOf({
          event_id: 'evt_3',
          event_type: 'adjustment.created',
          data: {
            id: 'adj_2',
            action,
            status: 'approved',
            transaction_id: 'txn_1',
            currency_code: 'EUR',
            totals: { total: '1050' },
          },
        }),
      );
      testMatch.like(event, {
        disputeId: 'adj_2',
        disputeStatus,
        paymentId: 'txn_1',
        amount: { value: 1050, currency: 'EUR' },
      });
      assert.equal(event?.refundId, undefined, action);
      assert.equal(event?.status, undefined, action);
    }
    // A credit is neither a refund nor a dispute.
    const [credit] = await payment.verify(
      notificationOf({
        event_id: 'evt_4',
        event_type: 'adjustment.created',
        data: { id: 'adj_3', action: 'credit', transaction_id: 'txn_1' },
      }),
    );
    assert.equal(credit?.disputeId, undefined);
    assert.equal(credit?.refundId, undefined);
  });

  test('[payment-t189] a wrong secret, an old timestamp, a missing header, a rotated secret', async () => {
    const payment = await connected();
    const cases = [
      notificationOf(COMPLETED, 'other'),
      notificationOf(COMPLETED, KEYS.webhookSecret, Math.floor(Date.now() / 1000) - 600),
      { headers: { 'paddle-signature': 'ts=1' }, body: '{}' },
      { headers: {}, body: '{}' },
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    const current = notificationOf(COMPLETED);
    const old = notificationOf(COMPLETED, 'old-secret');
    const header = `${String(old.headers['Paddle-Signature'])};${String(current.headers['Paddle-Signature']).split(';')[1] ?? ''}`;
    const events = await payment.verify({
      headers: { 'paddle-signature': header },
      body: current.body,
    });
    assert.equal(events.length, 1);
    const none = PaymentPaddle.named('none')
      .configure({ apiKey: KEYS.apiKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(current)),
      'leyyo.payment.paddle.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t190] the codes of Paddle first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'authentication_malformed'), PaymentAuthenticationError],
      [errorOf(403, 'forbidden'), PaymentAuthenticationError],
      [errorOf(404, 'not_found'), PaymentNotFoundError],
      [errorOf(400, 'transaction_immutable'), PaymentRejectedError],
      [errorOf(409, 'conflict'), PaymentConflictError],
      [errorOf(429, 'too_many_requests'), PaymentQuotaError],
      [errorOf(500, 'internal_error'), PaymentProviderError],
      [errorOf(503, 'service_unavailable'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('txn_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({
      status: 201,
      body: { data: { id: 'txn_1', status: 'ready', checkout: null } },
    });
    await assert.rejects(payment.checkout(ORDER), PaymentOutcomeUnknownError);
  });

  test('[payment-t191] a server nothing listens on, an empty key', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('txn_1'), PaymentUnavailableError);
    const wrong = PaymentPaddle.named('wrong').configure({ apiKey: ' ' }).attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.paddle.missing-key',
    );
  });

  test("[payment-t192] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(400, 'transaction_payment_method_declined'));
    const e = await testTool.rejectionOf(payment.get('txn_1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'transaction_payment_method_declined');
  });
});

describe('package', () => {
  test('[payment-t193] the config and the addresses', () => {
    assert.equal(PAYMENT_PADDLE_CONFIG, 'leyyo.payment.paddle.PaymentPaddleConfig');
    assert.equal(PAYMENT_PADDLE_BASE_URL, 'https://api.paddle.com');
    assert.equal(PAYMENT_PADDLE_SANDBOX_URL, 'https://sandbox-api.paddle.com');
    assert.equal(typeof PaymentPaddleConfig, 'function');
  });

  describe('the tolerance of Paddle', () => {
    test('[payment-t305] a ts more than 5 seconds old is refused by default; the options may widen it', async () => {
      const payment = await connected();
      const old = notificationOf(COMPLETED, KEYS.webhookSecret, Math.floor(Date.now() / 1000) - 60);
      assert.ok((await testTool.rejectionOf(payment.verify(old))) instanceof PaymentSignatureError);
      payments.$testReset();
      const wide = await connected({ webhookToleranceMs: 300_000 });
      const [event] = await wide.verify(old);
      assert.ok(event !== undefined);
    });
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t585] a part refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.refund({ paymentId: 'txn_7', amount: { value: 5000, currency: 'EUR' } }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});
