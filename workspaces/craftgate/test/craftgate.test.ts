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
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentUnavailableError,
  payments,
  type PaymentErrorClass,
  type PaymentSplit,
} from '@leyyo/payment';
import {
  PAYMENT_CRAFTGATE_BASE_URL,
  PAYMENT_CRAFTGATE_CONFIG,
  PAYMENT_CRAFTGATE_SANDBOX_BASE_URL,
  PaymentCraftgate,
  PaymentCraftgateConfig,
  type PaymentCraftgateOptions,
} from '@leyyo/payment-craftgate';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  errorOf,
  KEYS,
  paymentOf,
  signatureOf,
  SPLIT_ID,
  STORED_CARD,
  webhookOf,
} from './craftgate-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Craftgate connection to the fake, open. */
async function connected(extra: Partial<PaymentCraftgateOptions> = {}): Promise<PaymentCraftgate> {
  attachFetch();
  const payment = PaymentCraftgate.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const ORDER = {
  amount: { value: 1050, currency: 'TRY' },
  reference: 'R-1001',
};

describe('requests', () => {
  test('[payment-t131] a checkout form: signed headers, the idempotency key, prices as decimals, lines as totals', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      ...ORDER,
      returnUrl: 'https://velo.example/callback',
      cancelUrl: 'https://velo.example/cart',
      capture: 'manual',
      idempotencyKey: 'order-1001',
      customer: { ip: '203.0.113.10', email: 'rider@velo.example' },
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/payment/v1/checkout-payments/init');
    assert.equal(request.headers['x-api-key'], KEYS.apiKey);
    assert.equal(request.headers['x-auth-version'], '1');
    assert.match(String(request.headers['x-rnd-key']), /^[A-Za-z0-9]{16}$/);
    assert.equal(request.headers['x-signature'], signatureOf(request, api.url()));
    assert.equal(request.headers['x-idempotency-key'], 'order-1001');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      price: 10.5,
      paidPrice: 10.5,
      currency: 'TRY',
      paymentGroup: 'PRODUCT',
      paymentPhase: 'PRE_AUTH',
      conversationId: 'R-1001',
      clientIp: '203.0.113.10',
      items: [
        { name: 'City bike', price: 6, externalId: 'bike' },
        { name: 'Helmet', price: 4.5 },
      ],
      callbackUrl: 'https://velo.example/callback',
      returnBackUrl: 'https://velo.example/cart',
    });
    testMatch.like(checkout, {
      id: 'tok-1',
      url: 'https://sandbox-checkout.craftgate.io/?token=tok-1',
    });
    assert.ok(checkout.expiresAt instanceof Date);
  });

  test('[payment-t132] a payment with a stored card; a key of three decimals', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const made = await payment.create({ ...ORDER, paymentMethod: STORED_CARD });
    const [request] = since(before);
    assert.equal(request?.path, '/payment/v1/card-payments');
    testMatch.like(request.body, {
      walletPrice: 0,
      installment: 1,
      paymentPhase: 'AUTH',
      card: { cardUserKey: 'velo-user', cardToken: 'velo-card' },
    });
    assert.match(String(request.headers['x-idempotency-key']), /^[0-9a-f-]{36}$/);
    testMatch.like(made, {
      status: 'succeeded',
      amount: { value: 1050, currency: 'TRY' },
      capturedAmount: { value: 1050 },
      reference: 'R-1001',
    });
    await payment.create({
      ...ORDER,
      amount: { value: 1005, currency: 'KWD' },
      paymentMethod: STORED_CARD,
    });
    testMatch.like(since(before)[1]?.body, { price: 1.005, currency: 'KWD' });
  });

  test('[payment-t133] get by number or by checkout token, a partial post-auth, a cancel', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.get('42'), { id: '42', status: 'succeeded' });
    testMatch.like(await payment.get('tok-9'), { id: '7' });
    const captured = await payment.capture({
      paymentId: '42',
      amount: { value: 900, currency: 'TRY' },
    });
    testMatch.like(captured, { status: 'succeeded', providerStatus: 'SUCCESS/POST_AUTH' });
    testMatch.like(await payment.cancel({ paymentId: '42' }), { status: 'canceled' });
    // A partial capture reads the payment's currency first.
    const [get, token, captureRead, capture, cancel] = since(before);
    assert.equal(captureRead?.path, '/payment/v1/card-payments/42');
    assert.equal(get?.method, 'GET');
    assert.equal(get.path, '/payment/v1/card-payments/42');
    assert.equal(get.headers['x-signature'], signatureOf(get, api.url()));
    assert.equal(get.headers['x-idempotency-key'], undefined);
    assert.equal(token?.path, '/payment/v1/checkout-payments/tok-9');
    assert.equal(capture?.path, '/payment/v1/card-payments/42/post-auth');
    testMatch.same(capture.body, { paidPrice: 9 });
    assert.equal(cancel?.path, '/payment/v1/refunds');
    testMatch.same(cancel.body, { paymentId: 42 });
  });

  test('[payment-t134] a full refund, a partial one through its transaction, several transactions refused', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.refund({ paymentId: '42', reference: 'RF-1' }), {
      paymentId: '42',
      status: 'succeeded',
      amount: { value: 1050, currency: 'TRY' },
    });
    const part = await payment.refund({ paymentId: '42', amount: { value: 300, currency: 'TRY' } });
    testMatch.like(part, { amount: { value: 300 } });
    // A partial refund reads the payment's currency first.
    const [full, currencyRead, read, transaction] = since(before);
    assert.equal(currencyRead?.method, 'GET');
    testMatch.same(full?.body, { paymentId: 42, conversationId: 'RF-1' });
    assert.equal(read?.method, 'GET');
    assert.equal(transaction?.path, '/payment/v1/refund-transactions');
    testMatch.same(transaction.body, { paymentTransactionId: 420, refundPrice: 3 });
    // The base reads the currency first, then the driver reads the transactions.
    const several = paymentOf(42, 'SUCCESS', 'AUTH', {
      paymentTransactions: [{ id: 1 }, { id: 2 }],
    });
    api.next.push(several, several);
    await assert.rejects(
      payment.refund({ paymentId: '42', amount: { value: 300, currency: 'TRY' } }),
      PaymentRejectedError,
    );
  });

  test('[payment-t135] statuses of a payment', async () => {
    const payment = await connected();
    for (const [status, phase, expected] of [
      ['SUCCESS', 'PRE_AUTH', 'authorized'],
      ['SUCCESS', 'POST_AUTH', 'succeeded'],
      ['FAILURE', 'AUTH', 'failed'],
      ['INIT_THREEDS', 'AUTH', 'requires-action'],
      ['CALLBACK_THREEDS', 'AUTH', 'requires-action'],
      ['WAITING', 'AUTH', 'pending'],
    ] as const) {
      api.next.push(
        paymentOf(1, status, phase, {
          paymentError: { errorCode: '10051', errorGroup: 'NOT_SUFFICIENT_FUNDS' },
        }),
      );
      const read = await payment.get('1');
      assert.equal(read.status, expected, `${status} ${phase}`);
    }
    api.next.push(
      paymentOf(1, 'FAILURE', 'AUTH', { paymentError: { errorGroup: 'DO_NOT_HONOUR' } }),
    );
    testMatch.like(await payment.get('1'), { failure: 'DO_NOT_HONOUR' });
  });

  test('[payment-t136] refused before the call: a currency, a card that is not stored, an id that is no number', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      [
        'currency',
        payment.create({
          ...ORDER,
          amount: { value: 1050, currency: 'CHF' },
          paymentMethod: STORED_CARD,
        }),
      ],
      ['payment-method', payment.create(ORDER)],
      ['payment-method', payment.create({ ...ORDER, paymentMethod: 'tok_visa' })],
      ['metadata', payment.create({ ...ORDER, paymentMethod: STORED_CARD, metadata: { a: 'b' } })],
      ['payment-id', payment.capture({ paymentId: 'tok-1' })],
      ['payment-id', payment.refund({ paymentId: 'tok-1' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });
});

describe('webhooks', () => {
  test('[payment-t137] the signed fields of each kind of event', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof webhookOf>, Record<string, unknown>][] = [
      [webhookOf('API_AUTH', 'SUCCESS', '42'), { type: 'API_AUTH', paymentId: '42' }],
      [webhookOf('THREEDS_VERIFY', 'FAILURE', '43'), { paymentId: '43', status: 'failed' }],
      [webhookOf('CHECKOUTFORM_AUTH', 'SUCCESS', 'tok-1'), { checkoutId: 'tok-1' }],
      [webhookOf('REFUND', 'SUCCESS', '7'), { refundId: '7' }],
    ];
    for (const [notification, expected] of cases) {
      const events = await payment.verify(notification);
      assert.equal(events.length, 1);
      testMatch.like(events[0], expected);
    }
    const [event] = await payment.verify(webhookOf());
    assert.equal(event?.occurredAt?.getTime(), 1_763_700_000_000);
    assert.equal(event.status, undefined);
  });

  test('[payment-t138] another key, no header, a body that is no JSON; no webhook key', async () => {
    const payment = await connected();
    const valid = webhookOf();
    for (const notification of [
      webhookOf('API_AUTH', 'SUCCESS', '1', 'other-key'),
      { ...valid, headers: {} },
      { ...valid, body: 'not json' },
      { ...valid, body: '{}' },
    ]) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    const none = PaymentCraftgate.named('none')
      .configure({ apiKey: KEYS.apiKey, secretKey: KEYS.secretKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.craftgate.missing-webhook-key',
    );
  });
});

describe('errors', () => {
  test('[payment-t139] a payment error (a group, a code above 10000), then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(400, '10051', 'NOT_SUFFICIENT_FUNDS'), PaymentDeclinedError],
      [errorOf(400, '10012'), PaymentDeclinedError],
      [errorOf(400, '100'), PaymentRejectedError],
      [errorOf(401, '2'), PaymentAuthenticationError],
      [errorOf(404, '7'), PaymentNotFoundError],
      [errorOf(500, '8'), PaymentProviderError],
      [errorOf(503, '9'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ body: { data: { id: 1 } } });
    await assert.rejects(payment.get('1'), PaymentProviderError);
    api.next.push({ body: {} });
    await assert.rejects(payment.get('1'), PaymentProviderError);
  });

  test('[payment-t140] a server nothing listens on, and missing keys', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('1'), PaymentUnavailableError);
    const none = PaymentCraftgate.named('none')
      .configure({ apiKey: KEYS.apiKey, secretKey: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.craftgate.missing-credentials',
    );
  });

  test('[payment-t141] the config and the addresses', () => {
    assert.equal(PAYMENT_CRAFTGATE_CONFIG, 'leyyo.payment.craftgate.PaymentCraftgateConfig');
    assert.equal(PAYMENT_CRAFTGATE_BASE_URL, 'https://api.craftgate.io');
    assert.equal(PAYMENT_CRAFTGATE_SANDBOX_BASE_URL, 'https://sandbox-api.craftgate.io');
    assert.equal(typeof PaymentCraftgateConfig, 'function');
  });

  test("[payment-t142] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(400, '10051', 'NOT_SUFFICIENT_FUNDS'));
    const e = await testTool.rejectionOf(payment.get('1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'NOT_SUFFICIENT_FUNDS');
  });
});

describe('splits', () => {
  test('[payment-t505] one item per member, refunded by member, approved once', async () => {
    const payment = await connected();
    const lira = (value: number): { value: number; currency: string } => ({
      value,
      currency: 'TRY',
    });
    const order = {
      amount: lira(1050),
      reference: 'R-1001',
      splits: [
        { seller: '11', amount: lira(550), fee: lira(50), reference: 'R-1001-1' },
        { seller: '12', amount: lira(400), fee: lira(50) },
      ],
    };
    const items = [
      {
        name: 'R-1001',
        price: 6,
        externalId: 'R-1001-1',
        subMerchantMemberId: 11,
        subMerchantMemberPrice: 5.5,
      },
      { name: 'R-1001', price: 4.5, subMerchantMemberId: 12, subMerchantMemberPrice: 4 },
    ];
    await payment.create({ ...order, paymentMethod: STORED_CARD });
    testMatch.same((api.requests().at(-1)?.body as { items?: unknown }).items, items);
    await payment.checkout({ ...order, returnUrl: 'https://velo.example/done' });
    testMatch.same((api.requests().at(-1)?.body as { items?: unknown }).items, items);

    const paymentId = String(SPLIT_ID);
    await payment.refund({
      paymentId,
      amount: lira(300),
      splits: [{ seller: '12', amount: lira(300) }],
    });
    const refund = api.requests().at(-1);
    assert.equal(refund?.path, '/payment/v1/refund-transactions');
    testMatch.like(refund.body, { paymentTransactionId: 771, refundPrice: 3 });

    await payment.releaseSplit({ paymentId, seller: '11', idempotencyKey: 'release-1' });
    const release = api.requests().at(-1);
    assert.equal(release?.path, '/settlement/v1/payment-transactions/approve');
    assert.equal(release.headers['x-idempotency-key'], 'release-1');
    testMatch.same(release.body, { paymentTransactionIds: [770] });
    // Approved before: only read.
    await payment.releaseSplit({ paymentId, seller: '12' });
    assert.equal(api.requests().at(-1)?.method, 'GET');
    // The approval taken back: of the approved transaction only.
    await payment.holdSplit({ paymentId, seller: '12', idempotencyKey: 'hold-1' });
    const hold = api.requests().at(-1);
    assert.equal(hold?.path, '/settlement/v1/payment-transactions/disapprove');
    assert.equal(hold.headers['x-idempotency-key'], 'hold-1');
    testMatch.same(hold.body, { paymentTransactionIds: [771] });
    await payment.holdSplit({ paymentId, seller: '11' });
    assert.equal(api.requests().at(-1)?.method, 'GET');
    // A failed approval comes with HTTP 200.
    api.next.push(
      paymentOf(SPLIT_ID, 'SUCCESS', 'AUTH', {
        paymentTransactions: [{ id: 770, subMerchantMemberId: 11 }],
      }),
      {
        body: { data: { size: 1, items: [{ approvalStatus: 'FAILURE', failedReasonCode: '10' }] } },
      },
    );
    const failed = await testTool.rejectionOf(payment.releaseSplit({ paymentId, seller: '11' }));
    assert.ok(failed instanceof PaymentRejectedError);
    assert.equal(failed.params['reason'], '10');

    const line = [{ name: 'City bike', quantity: 1, unitAmount: 1050 }];
    const back = (splits: readonly PaymentSplit[]): Promise<unknown> =>
      payment.refund({ paymentId, amount: lira(100), splits });
    for (const [field, run] of [
      ['items', () => payment.create({ ...order, items: line, paymentMethod: STORED_CARD })],
      [
        'splits',
        () =>
          payment.create({
            ...order,
            splits: [{ seller: 'velo', amount: lira(1050) }],
            paymentMethod: STORED_CARD,
          }),
      ],
      ['splits', () => back([{ seller: '11', amount: lira(90), fee: lira(10) }])],
      [
        'splits',
        () =>
          back([
            { seller: '11', amount: lira(50) },
            { seller: '12', amount: lira(50) },
          ]),
      ],
      ['splits', () => back([{ seller: '13', amount: lira(100) }])],
      [
        'splits',
        () =>
          payment.capture({
            paymentId,
            amount: lira(100),
            splits: [{ seller: '11', amount: lira(100) }],
          }),
      ],
    ] as const) {
      const e = await testTool.rejectionOf(run());
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t581] a part refund or a release whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.refund({ paymentId: '42', amount: { value: 300, currency: 'TRY' } }),
      () => payment.releaseSplit({ paymentId: '42', seller: '11' }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});
