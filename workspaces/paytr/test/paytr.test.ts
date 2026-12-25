import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentCurrencyMismatchError,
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
  PAYMENT_PAYTR_BASE_URL,
  PAYMENT_PAYTR_CONFIG,
  PaymentPaytr,
  PaymentPaytrConfig,
  type PaymentPaytrOptions,
} from '@leyyo/payment-paytr';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CUSTOMER,
  errorOf,
  formOf,
  KEYS,
  notificationOf,
  statusOf,
  tokenOf,
} from './paytr-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A PayTR connection to the fake, open. */
async function connected(extra: Partial<PaymentPaytrOptions> = {}): Promise<PaymentPaytr> {
  attachFetch();
  const payment = PaymentPaytr.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const CHECKOUT = {
  amount: { value: 1050, currency: 'TRY' },
  reference: 'R1001',
  returnUrl: 'https://velo.example/ok',
  customer: CUSTOMER,
};

describe('checkout', () => {
  test('[payment-t208] get-token with every field, the basket in base64 and the hash in order', async () => {
    const before = api.requests().length;
    const payment = await connected({ testMode: true, maxInstallment: 6 });
    // No call at connect.
    assert.equal(api.requests().length, before);
    const expiresAt = new Date(Date.now() + 45 * 60 * 1000 - 1000);
    const checkout = await payment.checkout({
      ...CHECKOUT,
      cancelUrl: 'https://velo.example/fail',
      locale: 'en-GB',
      expiresAt,
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/odeme/api/get-token');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['correlation-id'], undefined);
    const form = formOf(request);
    const basket = Buffer.from(form['user_basket'] ?? '', 'base64').toString('utf8');
    assert.equal(basket, '[["City bike","3.00",2],["Helmet","4.50",1]]');
    testMatch.same(form, {
      merchant_id: '100001',
      user_ip: '203.0.113.10',
      merchant_oid: 'R1001',
      email: 'rider@velo.example',
      payment_amount: '1050',
      user_basket: form['user_basket'] ?? '',
      no_installment: '0',
      max_installment: '6',
      currency: 'TL',
      test_mode: '1',
      paytr_token: tokenOf(
        '100001',
        '203.0.113.10',
        'R1001',
        'rider@velo.example',
        '1050',
        form['user_basket'] ?? '',
        '0',
        '6',
        'TL',
        '1',
      ),
      user_name: 'Deniz Rider',
      user_address: '1 Example Street, Istanbul',
      user_phone: '+12025550100',
      merchant_ok_url: 'https://velo.example/ok',
      merchant_fail_url: 'https://velo.example/fail',
      timeout_limit: '45',
      lang: 'en',
    });
    testMatch.like(checkout, { paymentId: 'R1001', expiresAt });
    assert.equal(checkout.url, `${api.url()}/odeme/guvenli/${checkout.id}`);
  });

  test('[payment-t209] refused before the call: a reference with a dash, a customer, a currency, a language, metadata', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Parameters<PaymentPaytr['checkout']>[0]][] = [
      ['reference', { ...CHECKOUT, reference: 'R-1001' }],
      ['customer', { ...CHECKOUT, customer: { ...CUSTOMER, phone: undefined } }],
      ['customer', { ...CHECKOUT, customer: { ...CUSTOMER, email: 'rıza@velo.example' } }],
      ['currency', { ...CHECKOUT, amount: { value: 1050, currency: 'JPY' } }],
      ['locale', { ...CHECKOUT, locale: 'de' }],
      ['metadata', { ...CHECKOUT, metadata: { channel: 'web' } }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.checkout(request));
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });

  test("[payment-t210] a failed token is refused with PayTR's reason; the fail page defaults to the return page", async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push({ body: { status: 'failed', reason: 'paytr_token gecersiz' } });
    const e = await testTool.rejectionOf(payment.checkout(CHECKOUT));
    assert.ok(e instanceof PaymentRejectedError);
    assert.equal(e.params['reason'], 'paytr_token gecersiz');
    await payment.checkout(CHECKOUT);
    const [, request] = since(before);
    assert.ok(request !== undefined);
    assert.equal(formOf(request)['merchant_fail_url'], 'https://velo.example/ok');
  });
});

describe('status and refunds', () => {
  test('[payment-t211] the status query: its token, a comma decimal, refunds in part and in full', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.get('R1001'), {
      id: 'R1001',
      status: 'succeeded',
      amount: { value: 1050, currency: 'TRY' },
      reference: 'R1001',
    });
    const [request] = since(before);
    assert.equal(request?.path, '/odeme/durum-sorgu');
    testMatch.same(formOf(request), {
      merchant_id: '100001',
      merchant_oid: 'R1001',
      paytr_token: tokenOf('100001', 'R1001'),
    });
    api.next.push(statusOf(['1.25']));
    testMatch.like(await payment.get('R1001'), {
      status: 'partially-refunded',
      refundedAmount: { value: 125 },
    });
    api.next.push(statusOf(['5', '5.50']));
    testMatch.like(await payment.get('R1001'), { status: 'refunded' });
    for (const [errNo, cls] of [
      ['003', PaymentAuthenticationError],
      ['004', PaymentNotFoundError],
      ['999', PaymentProviderError],
    ] as const) {
      api.next.push(errorOf(errNo));
      await assert.rejects(payment.get('R1001'), cls);
    }
  });

  test('[payment-t212] a refund of an amount in decimal TL, its token and its reference number', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const refund = await payment.refund({
      paymentId: 'R1001',
      amount: { value: 1025, currency: 'TRY' },
      reference: 'RF1',
      reason: 'damaged bike',
    });
    // A partial refund reads the payment's currency first (the status query).
    const [read, request] = since(before);
    assert.equal(read?.path, '/odeme/durum-sorgu');
    assert.equal(request?.path, '/odeme/iade');
    testMatch.same(formOf(request), {
      merchant_id: '100001',
      merchant_oid: 'R1001',
      return_amount: '10.25',
      paytr_token: tokenOf('100001', 'R1001', '10.25'),
      reference_no: 'RF1',
    });
    testMatch.like(refund, {
      id: 'RF1',
      paymentId: 'R1001',
      status: 'succeeded',
      amount: { value: 1025, currency: 'TRY' },
    });
  });

  test('[payment-t213] a refund without an amount gives back what is left; its number comes from the key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(statusOf(['2.50']));
    const refund = await payment.refund({
      paymentId: 'R1001',
      idempotencyKey: 'order-1001:refund',
    });
    const [status, request] = since(before);
    assert.equal(status?.path, '/odeme/durum-sorgu');
    assert.ok(request !== undefined);
    testMatch.like(formOf(request), { return_amount: '8.00', reference_no: 'order1001refund' });
    assert.equal(refund.amount?.value, 800);
    api.next.push(statusOf(['10.50']));
    await assert.rejects(payment.refund({ paymentId: 'R1001' }), PaymentRejectedError);
  });

  test('[payment-t214] the err_no of the refund API, and what is refused before the call', async () => {
    const payment = await connected();
    const cases: [string, PaymentErrorClass][] = [
      ['000', PaymentQuotaError],
      ['001', PaymentAuthenticationError],
      ['004', PaymentAuthenticationError],
      ['005', PaymentNotFoundError],
      ['009', PaymentRejectedError],
      ['010', PaymentRejectedError],
      ['002', PaymentRejectedError],
    ];
    const amount = { value: 100, currency: 'TRY' };
    for (const [errNo, cls] of cases) {
      // The status query of the currency first, then the refund's error.
      api.next.push(statusOf(), { body: { status: 'error', err_no: errNo, err_msg: 'fake' } });
      const e = await testTool.rejectionOf(payment.refund({ paymentId: 'R1001', amount }));
      assert.ok(e instanceof cls, `${errNo}: ${String(e)}`);
    }
    const before = api.requests().length;
    for (const [field, running] of [
      ['payment-id', payment.refund({ paymentId: 'R-1001', amount })],
      ['reference', payment.refund({ paymentId: 'R1001', amount, reference: 'RF-1' })],
    ] as const) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    // Another currency than the payment's is refused by the base.
    await assert.rejects(
      payment.refund({ paymentId: 'R1001', amount: { value: 100, currency: 'JPY' } }),
      PaymentCurrencyMismatchError,
    );
    // Only the status queries of the currency were sent, never a refund.
    testMatch.same(
      since(before).map((r) => r.path),
      ['/odeme/durum-sorgu', '/odeme/durum-sorgu', '/odeme/durum-sorgu'],
    );
  });
});

describe('callbacks', () => {
  test('[payment-t215] a hashed callback form: success and failure', async () => {
    const payment = await connected();
    const events = await payment.verify(notificationOf());
    assert.equal(events.length, 1);
    testMatch.same(events[0], {
      type: 'paytr.success',
      paymentId: 'R1001',
      reference: 'R1001',
      status: 'succeeded',
      amount: { value: 1050, currency: 'TRY' },
    });
    const [failed] = await payment.verify(notificationOf('R1002', 'failed', '0'));
    testMatch.like(failed, { paymentId: 'R1002', status: 'failed' });
  });

  test('[payment-t216] another key, a missing hash and another content type are refused', async () => {
    const payment = await connected();
    const valid = notificationOf();
    const cases = [
      notificationOf('R1001', 'success', '1050', 'other-key'),
      { ...valid, body: String(valid.body).replace(/&hash=[^&]*/, '') },
      { ...valid, headers: { 'content-type': 'application/json' } },
      { ...valid, body: String(valid.body).replace('status=success', 'status=failed') },
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
  });
});

describe('errors and setup', () => {
  test('[payment-t217] statuses of the HTTP answer, an answer that is no JSON, a server nothing listens on', async () => {
    const payment = await connected();
    for (const [status, cls] of [
      [401, PaymentAuthenticationError],
      [429, PaymentQuotaError],
      [500, PaymentProviderError],
      [503, PaymentUnavailableError],
    ] as const) {
      api.next.push({ status, body: 'x' });
      await assert.rejects(payment.get('R1001'), cls);
    }
    api.next.push({ body: 'not json' });
    await assert.rejects(payment.get('R1001'), PaymentProviderError);
    const down = PaymentPaytr.named('down')
      .configure({ ...KEYS, baseUrl: 'http://127.0.0.1:9' })
      .attach();
    await down.connect();
    await assert.rejects(down.get('R1001'), PaymentUnavailableError);
  });

  test('[payment-t321] the JSON of an answer is read whatever its content type', async () => {
    const payment = await connected();
    // The answers of PayTR's docs, as a PHP endpoint sends them by default (text/html), as
    // text/plain, and with no content type at all (bytes for HttpClient).
    const as = (body: unknown, type: string | undefined): Parameters<typeof api.next.push>[0] => ({
      body: JSON.stringify(body),
      ...(type === undefined ? {} : { headers: { 'content-type': type } }),
    });
    for (const type of ['text/html; charset=UTF-8', 'text/plain', undefined]) {
      api.next.push(as({ status: 'success', token: 'tok-1' }, type));
      assert.match((await payment.checkout(CHECKOUT)).url, /tok-1$/);
      api.next.push(as(statusOf().body, type));
      testMatch.like(await payment.get('R1001'), { status: 'succeeded', amount: { value: 1050 } });
      api.next.push(as(statusOf().body, type));
      api.next.push(
        as(
          {
            status: 'success',
            is_test: 1,
            merchant_oid: 'R1001',
            return_amount: '1.00',
            reference_no: 'RF2',
          },
          type,
        ),
      );
      testMatch.like(
        await payment.refund({
          paymentId: 'R1001',
          amount: { value: 100, currency: 'TRY' },
          reference: 'RF2',
        }),
        { id: 'RF2', status: 'succeeded' },
      );
      // An error answer is read too: its err_no decides, not the content type.
      api.next.push(as({ status: 'error', err_no: '004', err_msg: 'fake' }, type));
      await assert.rejects(payment.get('R1001'), PaymentNotFoundError);
    }
  });

  test('[payment-t322] a refund whose answer cannot be read has an unknown outcome', async () => {
    const payment = await connected();
    const unreadable = [
      { body: '<html>busy</html>', headers: { 'content-type': 'text/html' } },
      { body: '{"status":', headers: { 'content-type': 'application/json' } },
      { body: '[1]', headers: { 'content-type': 'text/plain' } },
      { body: Buffer.from('\u0000\u0001') },
    ];
    for (const [index, reply] of unreadable.entries()) {
      api.next.push(statusOf());
      api.next.push(reply);
      const e = await testTool.rejectionOf(
        payment.refund({ paymentId: 'R1001', amount: { value: 100, currency: 'TRY' } }),
      );
      // The refund may have been made: reconcile with the status query, never refund again.
      assert.ok(e instanceof PaymentOutcomeUnknownError, `${String(index)}: ${String(e)}`);
      assert.equal(e.params['reason'], 'unreadable-answer');
      api.next.push(reply);
      await assert.rejects(payment.checkout(CHECKOUT), PaymentOutcomeUnknownError);
      // A read changed nothing: the provider's error.
      api.next.push(reply);
      await assert.rejects(payment.get('R1001'), PaymentProviderError);
    }
  });

  test('[payment-t218] missing credentials and a wrong number of installments stop the connect', async () => {
    attachFetch();
    const none = PaymentPaytr.named('none')
      .configure({ ...KEYS, merchantSalt: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.paytr.missing-credentials',
    );
    const wrong = PaymentPaytr.named('wrong')
      .configure({ ...KEYS, maxInstallment: 13 })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.paytr.invalid-installment',
    );
  });

  test('[payment-t219] the config and the default address', () => {
    assert.equal(PAYMENT_PAYTR_CONFIG, 'leyyo.payment.paytr.PaymentPaytrConfig');
    assert.equal(PAYMENT_PAYTR_BASE_URL, 'https://www.paytr.com');
    assert.equal(typeof PaymentPaytrConfig, 'function');
  });
});

describe('a full refund asked again after its answer was lost', () => {
  test('[payment-t600] with its own key or reference, nothing left is an unknown outcome; a read that fails is told as that read', async () => {
    const payment = await connected();
    for (const own of [{ idempotencyKey: 'refund-7' }, { reference: 'RF7' }]) {
      const before = api.requests().length;
      api.next.push(statusOf(['10.50']));
      const e = await testTool.rejectionOf(payment.refund({ paymentId: 'R1001', ...own }));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      testMatch.like(e.params, { reason: 'nothing-left', op: 'refund' });
      // Nothing is sent a second time.
      assert.deepEqual(
        api
          .requests()
          .slice(before)
          .filter((r) => r.path === '/odeme/iade'),
        [],
      );
    }
    api.next.push({ status: 503, body: {} });
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'R1001' }));
    assert.ok(e instanceof PaymentUnavailableError, String(e));
  });
});
