import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentTimeoutError,
  PaymentUnavailableError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_IYZICO_BASE_URL,
  PAYMENT_IYZICO_CONFIG,
  PAYMENT_IYZICO_SANDBOX_BASE_URL,
  PaymentIyzico,
  PaymentIyzicoConfig,
  paymentIyzicoSigner,
  type PaymentIyzicoOptions,
} from '@leyyo/payment-iyzico';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  authorizationOf,
  CUSTOMER,
  directWebhookOf,
  errorOf,
  KEYS,
  paymentOf,
  SELLERS,
  SPLIT_ID,
  webhookOf,
} from './iyzico-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** An iyzico connection to the fake, open. */
async function connected(extra: Partial<PaymentIyzicoOptions> = {}): Promise<PaymentIyzico> {
  attachFetch();
  const payment = PaymentIyzico.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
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
  returnUrl: 'https://velo.example/callback',
  customer: CUSTOMER,
};

describe('requests', () => {
  test('[payment-t144] a checkout form: IYZWSv2 of the path and the body, the buyer, the basket', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      ...ORDER,
      locale: 'tr-TR',
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/payment/iyzipos/checkoutform/initialize/auth/ecom');
    assert.match(String(request.headers['x-iyzi-rnd']), /^\d{22}$/);
    assert.equal(request.headers.authorization, authorizationOf(request));
    assert.equal(request.headers['correlation-id'], undefined);
    assert.match(String(request.headers['content-type']), /^application\/json/);
    testMatch.same(request.body, {
      locale: 'tr',
      conversationId: 'R-1001',
      price: '10.5',
      paidPrice: '10.5',
      currency: 'TRY',
      basketId: 'R-1001',
      paymentGroup: 'PRODUCT',
      callbackUrl: 'https://velo.example/callback',
      buyer: {
        id: 'C-1',
        name: 'Deniz',
        surname: 'Rider',
        identityNumber: '74300864791',
        email: 'rider@velo.example',
        gsmNumber: '+905350000000',
        registrationAddress: 'Moda Cd. 1',
        city: 'Istanbul',
        country: 'TR',
        ip: '203.0.113.10',
        zipCode: '34710',
      },
      billingAddress: {
        contactName: 'Deniz Rider',
        address: 'Moda Cd. 1',
        city: 'Istanbul',
        country: 'TR',
        zipCode: '34710',
      },
      basketItems: [
        { id: 'bike', name: 'City bike', category1: 'General', itemType: 'VIRTUAL', price: '6.0' },
        { id: '2', name: 'Helmet', category1: 'General', itemType: 'VIRTUAL', price: '4.5' },
      ],
    });
    testMatch.like(checkout, {
      id: 'tok-1',
      url: 'https://sandbox-cpp.iyzipay.com?token=tok-1&lang=en',
    });
    assert.ok(checkout.expiresAt instanceof Date);
  });

  test('[payment-t145] physical items carry the shipping address; refused fields before the call', async () => {
    const payment = await connected({ itemType: 'PHYSICAL', itemCategory: 'Bikes' });
    const before = api.requests().length;
    await payment.checkout(ORDER);
    testMatch.like(since(before)[0]?.body, {
      shippingAddress: { contactName: 'Deniz Rider' },
      basketItems: [{ category1: 'Bikes', itemType: 'PHYSICAL', price: '10.5', id: '1' }],
    });
    const after = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['currency', payment.checkout({ ...ORDER, amount: { value: 1050, currency: 'JPY' } })],
      ['customer', payment.checkout({ ...ORDER, customer: { email: 'rider@velo.example' } })],
      ['customer', payment.checkout({ ...ORDER, customer: { ...CUSTOMER, name: 'Deniz' } })],
      ['locale', payment.checkout({ ...ORDER, locale: 'de' })],
      ['metadata', payment.checkout({ ...ORDER, metadata: { a: 'b' } })],
      ['cancel-url', payment.checkout({ ...ORDER, cancelUrl: 'https://velo.example/cart' })],
      ['payment-id', payment.cancel({ paymentId: 'tok-1' })],
      ['payment-id', payment.refund({ paymentId: 'tok-1' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, after);
  });

  test('[payment-t146] get by id or by token, a cancel, refunds by the payment id', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.get('42'), {
      id: '42',
      status: 'succeeded',
      amount: { value: 1050, currency: 'TRY' },
      capturedAmount: { value: 1050 },
      reference: 'R-1001',
    });
    testMatch.like(await payment.get('tok-9'), { id: '7', status: 'succeeded' });
    testMatch.like(await payment.cancel({ paymentId: '42', idempotencyKey: 'cancel-1' }), {
      id: '42',
      status: 'canceled',
      amount: { value: 1050 },
    });
    const full = await payment.refund({ paymentId: '42', reference: 'RF-1' });
    testMatch.like(full, {
      id: 'RF-1',
      paymentId: '42',
      status: 'succeeded',
      amount: { value: 1050 },
    });
    const part = await payment.refund({ paymentId: '42', amount: { value: 300, currency: 'TRY' } });
    testMatch.like(part, { amount: { value: 300, currency: 'TRY' } });
    // A partial refund reads the payment's currency first, then the driver reads it again.
    const [get, form, cancel, read, refund, currencyRead, read2, refund2] = since(before);
    assert.equal(currencyRead?.path, '/payment/detail');
    testMatch.same(get?.body, { paymentId: '42' });
    testMatch.same(form?.body, { token: 'tok-9' });
    assert.equal(cancel?.path, '/payment/cancel');
    testMatch.same(cancel.body, { conversationId: 'cancel-1', paymentId: '42' });
    assert.equal(read?.path, '/payment/detail');
    assert.equal(refund?.path, '/v2/payment/refund');
    testMatch.same(refund.body, {
      conversationId: 'RF-1',
      paymentId: '42',
      price: '10.5',
      currency: 'TRY',
    });
    assert.equal(read2?.path, '/payment/detail');
    testMatch.like(refund2?.body, { price: '3.0' });
    assert.ok(refund2);
    assert.equal(refund2.headers.authorization, authorizationOf(refund2));
  });

  test('[payment-t350] a basket of several items is refunded item by item, in their order', async () => {
    const payment = await connected();
    api.next.push(paymentOf(42, {}, 2));
    const before = api.requests().length;
    const full = await payment.refund({ paymentId: '42', reference: 'RF-2' });
    api.next.push(paymentOf(42, {}, 2), paymentOf(42, {}, 2));
    // 7.00 of 10.50: the first item in full (6.00), 1.00 of the second.
    const part = await payment.refund({
      paymentId: '42',
      amount: { value: 700, currency: 'TRY' },
      idempotencyKey: 'part-1',
    });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => [r.path, r.body]),
      [
        ['/payment/detail', { paymentId: '42' }],
        [
          '/payment/refund',
          { conversationId: 'RF-2', paymentTransactionId: '420', price: '6.0', currency: 'TRY' },
        ],
        [
          '/payment/refund',
          { conversationId: 'RF-2', paymentTransactionId: '421', price: '4.5', currency: 'TRY' },
        ],
        // A partial refund reads the payment's currency first, then its items.
        ['/payment/detail', { paymentId: '42' }],
        ['/payment/detail', { paymentId: '42' }],
        [
          '/payment/refund',
          { conversationId: 'part-1', paymentTransactionId: '420', price: '6.0', currency: 'TRY' },
        ],
        [
          '/payment/refund',
          { conversationId: 'part-1', paymentTransactionId: '421', price: '1.0', currency: 'TRY' },
        ],
      ],
    );
    testMatch.like(full, { id: 'RF-2', status: 'succeeded', amount: { value: 1050 } });
    testMatch.like(part, { id: 'part-1', amount: { value: 700, currency: 'TRY' } });
    assert.equal(full.paymentId, '42');
  });

  test('[payment-t351] above the items nothing is sent; a failure after a refunded item says what went through', async () => {
    const payment = await connected();
    api.next.push(paymentOf(42, {}, 2), paymentOf(42, {}, 2));
    const before = api.requests().length;
    const above = await testTool.rejectionOf(
      payment.refund({ paymentId: '42', amount: { value: 1100, currency: 'TRY' } }),
    );
    assert.ok(above instanceof PaymentRejectedError, String(above));
    assert.equal(above.params['reason'], 'above-items');
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.path === '/payment/detail'),
    );
    // The first item is refunded, the second fails.
    const first = answerOf(
      {
        path: '/payment/refund',
        method: 'POST',
        headers: {},
        body: { paymentTransactionId: '420', price: '6.0', currency: 'TRY', conversationId: 'x' },
      } as unknown as Parameters<typeof answerOf>[0],
      0,
    );
    api.next.push(paymentOf(42, {}, 3), first, errorOf('5115'));
    const partly = await testTool.rejectionOf(payment.refund({ paymentId: '42' }));
    assert.ok(partly instanceof PaymentProviderError, String(partly));
    testMatch.like(partly.params, {
      reason: 'partly-refunded',
      refundedTransactions: ['420'],
      refundedAmount: '6.00',
    });
  });

  /** The answer of a refund of the item `420` (6.00), signed. */
  const FIRST_REFUND = (): ReturnType<typeof answerOf> =>
    answerOf(
      {
        path: '/payment/refund',
        method: 'POST',
        headers: {},
        body: { paymentTransactionId: '420', price: '6.0', currency: 'TRY', conversationId: 'x' },
      } as unknown as Parameters<typeof answerOf>[0],
      0,
    );

  test('[payment-t543] an item refunded before a wrong signature, an empty answer or the time limit is always named', async () => {
    const payment = await connected({ callTimeoutMs: 400 });
    const wrong = { body: { status: 'success', paymentId: '42', price: 4.5, signature: '00' } };
    for (const [second, expected] of [
      // iyzico said it refunded the second one too, only its signature does not match.
      [wrong, { refundedTransactions: ['420', '421'], refundedAmount: '10.50' }],
      [
        { status: 200 },
        {
          refundedTransactions: ['420'],
          refundedAmount: '6.00',
          unknownTransactions: ['421'],
        },
      ],
      [
        'hang',
        {
          refundedTransactions: ['420'],
          refundedAmount: '6.00',
          unknownTransactions: ['421'],
        },
      ],
      [errorOf('5115'), { refundedTransactions: ['420'], refundedAmount: '6.00' }],
    ] as const) {
      api.next.push(paymentOf(42, {}, 2), FIRST_REFUND(), second);
      const e = await testTool.rejectionOf(payment.refund({ paymentId: '42' }));
      assert.ok(e instanceof PaymentProviderError, String(e));
      testMatch.like(e.params, { reason: 'partly-refunded', ...expected });
      assert.equal('unknownTransactions' in e.params, 'unknownTransactions' in expected);
      assert.equal(e.$causes.length > 0, true);
    }
  });

  test('[payment-t544] nothing is sent for the items after the time limit, and a first item without an answer stays a timeout', async () => {
    const payment = await connected({ callTimeoutMs: 300 });
    api.next.push(paymentOf(42, {}, 3), FIRST_REFUND(), 'hang');
    const before = api.requests().length;
    await testTool.rejectionOf(payment.refund({ paymentId: '42' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(since(before).filter((r) => r.path === '/payment/refund').length, 2);
    api.next.push(paymentOf(42, {}, 2), 'hang');
    const e = await testTool.rejectionOf(payment.refund({ paymentId: '42' }));
    assert.ok(e instanceof PaymentTimeoutError, String(e));
  });

  test('[payment-t148] statuses of a payment', async () => {
    const payment = await connected();
    for (const [status, fraud, expected] of [
      ['SUCCESS', 1, 'succeeded'],
      ['SUCCESS', 0, 'pending'],
      ['SUCCESS', -1, 'failed'],
      ['FAILURE', 1, 'failed'],
      ['INIT_THREEDS', 1, 'requires-action'],
      ['CALLBACK_THREEDS', 1, 'requires-action'],
    ] as const) {
      api.next.push(paymentOf(1, { paymentStatus: status, fraudStatus: fraud }));
      assert.equal((await payment.get('1')).status, expected, `${status} ${String(fraud)}`);
    }
  });

  test('[payment-t149] an answer whose signature does not match is refused', async () => {
    const payment = await connected();
    const reply = paymentOf(1);
    api.next.push({ body: { ...(reply.body as object), price: 1000 } });
    const e = await testTool.rejectionOf(payment.get('1'));
    assert.ok(e instanceof PaymentProviderError, String(e));
    assert.equal(e.params['reason'], 'signature');
  });
});

describe('webhooks', () => {
  test('[payment-t150] a hosted page and a direct payment, signed with V3', async () => {
    const payment = await connected();
    const [hosted] = await payment.verify(webhookOf());
    testMatch.like(hosted, {
      id: 'ref-1',
      type: 'CHECKOUT_FORM_AUTH',
      paymentId: '42',
      checkoutId: 'tok-1',
      reference: 'R-1001',
      status: 'succeeded',
    });
    assert.equal(hosted?.occurredAt?.getTime(), 1_763_700_000_000);
    const [direct] = await payment.verify(directWebhookOf('FAILURE'));
    testMatch.like(direct, { type: 'API_AUTH', paymentId: '43', status: 'failed' });
    const [waiting] = await payment.verify(webhookOf('INIT_THREEDS'));
    assert.equal(waiting?.status, undefined);
  });

  test('[payment-t151] another key, no header, a changed status, a body that is no JSON', async () => {
    const payment = await connected();
    const valid = webhookOf();
    for (const notification of [
      webhookOf('SUCCESS', 'other-key'),
      { ...valid, headers: {} },
      { ...valid, body: String(valid.body).replace('"SUCCESS"', '"FAILURE"') },
      { ...valid, body: 'not json' },
      { ...valid, body: '{}' },
    ]) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
  });
});

describe('errors', () => {
  test('[payment-t152] the codes of a failure (often with 200), then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf('10051', 'NOT_SUFFICIENT_FUNDS'), PaymentDeclinedError],
      [errorOf('10005'), PaymentDeclinedError],
      [errorOf('1000'), PaymentAuthenticationError],
      [errorOf('1001', undefined, 401), PaymentAuthenticationError],
      [errorOf('5086'), PaymentNotFoundError],
      [errorOf('1'), PaymentProviderError],
      [errorOf('11'), PaymentRejectedError],
      [{ status: 503, body: {} }, PaymentUnavailableError],
      [{ status: 404, body: {} }, PaymentNotFoundError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('1'));
      assert.ok(e instanceof cls, `${JSON.stringify(reply.body)}: ${String(e)}`);
    }
    api.next.push({ body: { status: 'success', paymentId: '1' } });
    await assert.rejects(payment.get('1'), PaymentProviderError);
    api.next.push({ body: 'not json', headers: { 'content-type': 'text/plain' } });
    await assert.rejects(payment.get('1'), PaymentProviderError);
  });

  test('[payment-t319] a system error (code 1, 2) or a 503 of a change is an unknown outcome', async () => {
    const payment = await connected();
    for (const reply of [errorOf('1'), errorOf('2'), { status: 503, body: {} }]) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.cancel({ paymentId: '42' }));
      // iyzico failed after the cancel arrived: it may have been made.
      assert.ok(
        e instanceof PaymentOutcomeUnknownError,
        `${JSON.stringify(reply.body)}: ${String(e)}`,
      );
    }
  });

  test('[payment-t343] a failed call is sent once, never retried', async () => {
    const payment = await connected();
    for (const reply of [{ status: 503, body: {} }, errorOf('1')]) {
      for (const running of [() => payment.get('42'), () => payment.cancel({ paymentId: '42' })]) {
        api.next.push(reply);
        const before = api.requests().length;
        await testTool.rejectionOf(running());
        assert.equal(api.requests().length, before + 1);
      }
    }
  });

  test('[payment-t153] a server nothing listens on, and missing keys', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('1'), PaymentUnavailableError);
    const none = PaymentIyzico.named('none')
      .configure({ apiKey: KEYS.apiKey, secretKey: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.iyzico.missing-credentials',
    );
  });

  test('[payment-t154] the config and the addresses', () => {
    assert.equal(PAYMENT_IYZICO_CONFIG, 'leyyo.payment.iyzico.PaymentIyzicoConfig');
    assert.equal(PAYMENT_IYZICO_BASE_URL, 'https://api.iyzipay.com');
    assert.equal(PAYMENT_IYZICO_SANDBOX_BASE_URL, 'https://sandbox-api.iyzipay.com');
    assert.equal(typeof PaymentIyzicoConfig, 'function');
  });

  test("[payment-t155] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf('10051', 'NOT_SUFFICIENT_FUNDS'));
    const e = await testTool.rejectionOf(payment.get('1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'NOT_SUFFICIENT_FUNDS');
  });
});

describe('signatures', () => {
  test("[payment-t156] IYZWSv2: the example of iyzico's own SDK (iyzipay-node, UtilsTest.js)", () => {
    // generateAuthorizationHeaderV2('IYZWSv2', 'api_key', ':', 'secret_key', 'uri', 'body',
    // 'random_string'): the SDK signs JSON.stringify(body), so the signed body is `"body"`.
    const header = paymentIyzicoSigner.authorization(
      { apiKey: 'api_key', secretKey: 'secret_key' },
      'random_string',
      'uri',
      '"body"',
    );
    assert.equal(
      header,
      'IYZWSv2 YXBpS2V5OmFwaV9rZXkmcmFuZG9tS2V5OnJhbmRvbV9zdHJpbmcmc2lnbmF0dXJlOjAxNzUwODkyMWEyOWVlNTYwMWJjZDFmYmU4M2VmZDJlMmJlNDNhZjAyZWNlZmYzMGNmMmU5MWE1MzlhYWIzNTU=',
    );
  });

  test("[payment-t157] an answer's signature: the example of iyzico's docs (Response Signature Validation)", () => {
    const signature = paymentIyzicoSigner.responseSignature(
      'sandbox-qaIiLIxhjMgx3LSKIVvp6j17NunHOFtD',
      ['22416032', 'TRY', 'basketId', 'conversationId', '10.50', 10.5],
    );
    assert.equal(signature, '836c3a6c8db86c81043f2ca74edb13518b54a813f454f8dd762f0dd658610173');
  });

  test('[payment-t158] the signer: the path without the query, a fresh random key per request', async () => {
    const signer = paymentIyzicoSigner.signer(() => KEYS);
    const body = new TextEncoder().encode('{"a":1}');
    const request = {
      method: 'POST' as const,
      url: 'https://sandbox-api.iyzipay.com/payment/detail?x=1',
      headers: {},
      body,
      isStreamBody: false,
    };
    const first = await signer(request);
    const second = await signer(request);
    assert.notEqual(first['x-iyzi-rnd'], second['x-iyzi-rnd']);
    assert.equal(
      first['Authorization'],
      paymentIyzicoSigner.authorization(
        KEYS,
        String(first['x-iyzi-rnd']),
        '/payment/detail',
        '{"a":1}',
      ),
    );
    const empty = await signer({
      method: 'POST',
      url: request.url,
      headers: {},
      isStreamBody: false,
    });
    assert.equal(
      empty['Authorization'],
      paymentIyzicoSigner.authorization(KEYS, String(empty['x-iyzi-rnd']), '/payment/detail', ''),
    );
  });
});

describe('splits', () => {
  test('[payment-t504] one basket item per seller, refunded by seller, approved once', async () => {
    const payment = await connected();
    const lira = (value: number): { value: number; currency: string } => ({
      value,
      currency: 'TRY',
    });
    const [one, two] = SELLERS;
    const order = {
      amount: lira(1050),
      reference: 'R-1001',
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      customer: CUSTOMER,
      splits: [
        { seller: one, amount: lira(550), fee: lira(50) },
        { seller: two, amount: lira(400), fee: lira(50) },
      ],
    };
    await payment.checkout(order);
    testMatch.like(api.requests().at(-1)?.body, {
      price: '10.5',
      basketItems: [
        {
          id: one,
          name: 'Bike rental',
          price: '6.0',
          subMerchantKey: one,
          subMerchantPrice: '5.5',
        },
        {
          id: two,
          name: 'Bike rental',
          price: '4.5',
          subMerchantKey: two,
          subMerchantPrice: '4.0',
        },
      ],
    });
    /** The bodies of the calls to `path` while `run` ran. */
    const sentTo = async (path: string, run: () => Promise<unknown>): Promise<unknown[]> => {
      const before = api.requests().length;
      await run();
      return api
        .requests()
        .slice(before)
        .filter((r) => r.path === path)
        .map((r) => r.body);
    };
    const paymentId = String(SPLIT_ID);
    testMatch.like(
      await sentTo('/payment/refund', () =>
        payment.refund({
          paymentId,
          amount: lira(500),
          splits: [
            { seller: two, amount: lira(300) },
            { seller: one, amount: lira(200) },
          ],
        }),
      ),
      [
        { paymentTransactionId: '770', price: '2.0' },
        { paymentTransactionId: '771', price: '3.0' },
      ],
    );
    const approvals = (seller: string): Promise<unknown[]> =>
      sentTo('/payment/iyzipos/item/approve', () => payment.releaseSplit({ paymentId, seller }));
    testMatch.like(await approvals(one), [{ paymentTransactionId: '770' }]);
    // Approved before: not sent again.
    testMatch.same(await approvals(two), []);
    // The approval taken back: of the approved item only.
    const holds = (seller: string): Promise<unknown[]> =>
      sentTo('/payment/iyzipos/item/disapprove', () => payment.holdSplit({ paymentId, seller }));
    testMatch.like(await holds(two), [{ paymentTransactionId: '771' }]);
    testMatch.same(await holds(one), []);

    const refund = (split: { seller: string; amount: number; fee?: number }): Promise<unknown> =>
      payment.refund({
        paymentId,
        amount: lira(split.amount + (split.fee ?? 0)),
        splits: [
          {
            seller: split.seller,
            amount: lira(split.amount),
            ...(split.fee === undefined ? {} : { fee: lira(split.fee) }),
          },
        ],
      });
    // More than the seller's item, a fee iyzico divides itself, an unknown seller.
    const above = await testTool.rejectionOf(refund({ seller: two, amount: 500 }));
    assert.ok(above instanceof PaymentRejectedError);
    assert.equal(above.params['reason'], 'above-items');
    const items = [{ name: 'City bike', quantity: 1, unitAmount: 1050 }];
    for (const [field, run] of [
      ['splits', () => refund({ seller: two, amount: 100, fee: 10 })],
      ['splits', () => refund({ seller: 'velo-404', amount: 100 })],
      ['items', () => payment.checkout({ ...order, items })],
    ] as const) {
      const e = await testTool.rejectionOf(run());
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], field);
    }
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t578] a refund or a release whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.refund({ paymentId: '42' }),
      () => payment.releaseSplit({ paymentId: '42', seller: 'one' }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});
