import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { X509Certificate } from 'node:crypto';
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
  PAYMENT_WECHATPAY_BASE_URL,
  PAYMENT_WECHATPAY_CONFIG,
  PaymentWechatpay,
  PaymentWechatpayConfig,
  paymentWechatpaySigner,
  type PaymentWechatpayOptions,
} from '@leyyo/payment-wechatpay';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  errorOf,
  isSigned,
  KEYS,
  notificationOf,
  orderOf,
  SDK_TEST_CERTIFICATE,
  SDK_TEST_KEY,
  SDK_TEST_SIGNATURE,
  SERIAL,
  signedHeaders,
  signedOf,
} from './wechatpay-api.ts';

const api = useFakeApi(answerOf);

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A WeChat Pay connection to the fake, open. */
async function connected(extra: Partial<PaymentWechatpayOptions> = {}): Promise<PaymentWechatpay> {
  attachFetch();
  const payment = PaymentWechatpay.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const ORDER = {
  amount: { value: 1050, currency: 'CNY' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
};

describe('requests', () => {
  test('[payment-t257] a Native order: the signature, the order, the QR code text', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const expiresAt = new Date('2030-01-01T10:00:00.000Z');
    const checkout = await payment.checkout({
      ...ORDER,
      description: 'Bike rental, one day',
      metadata: { channel: 'web' },
      customer: { ip: '203.0.113.10' },
      expiresAt,
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v3/pay/transactions/native');
    assert.ok(isSigned(request));
    assert.equal(request.headers.accept, 'application/json');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      appid: KEYS.appid,
      mchid: KEYS.mchid,
      description: 'Bike rental, one day',
      out_trade_no: 'R-1001',
      time_expire: '2030-01-01T10:00:00+00:00',
      attach: '{"channel":"web"}',
      notify_url: KEYS.notifyUrl,
      amount: { total: 1050, currency: 'CNY' },
      scene_info: { payer_client_ip: '203.0.113.10' },
    });
    testMatch.same(checkout, {
      id: 'R-1001',
      url: 'weixin://wxpay/bizpayurl/up?pr=NwY5Mz9&groupid=00',
      paymentId: 'R-1001',
      expiresAt,
    });
  });

  test('[payment-t258] an H5 order: the scene and the return address', async () => {
    const payment = await connected({ mode: 'h5' });
    const before = api.requests().length;
    const checkout = await payment.checkout({
      ...ORDER,
      customer: { ip: '203.0.113.10' },
    });
    const [request] = since(before);
    assert.equal(request?.path, '/v3/pay/transactions/h5');
    testMatch.like(request.body, {
      description: 'R-1001',
      scene_info: { payer_client_ip: '203.0.113.10', h5_info: { type: 'Wap' } },
    });
    assert.equal(
      checkout.url,
      'https://wx.tenpay.com/cgi-bin/mmpayweb-bin/checkmweb?prepay_id=wx2016&package=1&redirect_url=https%3A%2F%2Fvelo.example%2Freturn',
    );
    const e = await testTool.rejectionOf(payment.checkout(ORDER));
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
  });

  test('[payment-t259] get, close, refunds: the query, the 204 answer, the total read first', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.get('R-1001'), {
      id: 'R-1001',
      status: 'succeeded',
      providerStatus: 'SUCCESS',
      amount: { value: 1050, currency: 'CNY' },
      capturedAmount: { value: 1050 },
    });
    api.next.push(signedOf(undefined, 204), signedOf(orderOf('R-1001', 'CLOSED')));
    testMatch.like(await payment.cancel({ paymentId: 'R-1001' }), { status: 'canceled' });
    const full = await payment.refund({ paymentId: 'R-1001', reference: 'RF-1', reason: 'asked' });
    testMatch.like(full, {
      paymentId: 'R-1001',
      status: 'pending',
      providerStatus: 'PROCESSING',
      amount: { value: 1050, currency: 'CNY' },
    });
    const part = await payment.refund({
      paymentId: 'R-1001',
      amount: { value: 300, currency: 'CNY' },
      idempotencyKey: 'refund.1:a',
    });
    testMatch.like(part, { amount: { value: 300 } });
    const [get, close, , read, refund, , refund2] = since(before);
    assert.equal(get?.method, 'GET');
    assert.equal(get.url, `/v3/pay/transactions/out-trade-no/R-1001?mchid=${KEYS.mchid}`);
    assert.ok(isSigned(get));
    assert.equal(close?.path, '/v3/pay/transactions/out-trade-no/R-1001/close');
    testMatch.same(close.body, { mchid: KEYS.mchid });
    assert.equal(read?.method, 'GET');
    testMatch.same(refund?.body, {
      out_trade_no: 'R-1001',
      out_refund_no: 'RF-1',
      reason: 'asked',
      notify_url: KEYS.notifyUrl,
      amount: { refund: 1050, total: 1050, currency: 'CNY' },
    });
    testMatch.like(refund2?.body, {
      out_refund_no: (refund2?.body as { out_refund_no: string }).out_refund_no,
      amount: { refund: 300, total: 1050 },
    });
    assert.match((refund2?.body as { out_refund_no: string }).out_refund_no, /^[0-9a-f]{32}$/);
  });

  test('[payment-t260] the states of an order', async () => {
    const payment = await connected();
    for (const [state, expected] of [
      ['SUCCESS', 'succeeded'],
      ['REFUND', 'refunded'],
      ['NOTPAY', 'pending'],
      ['USERPAYING', 'pending'],
      ['CLOSED', 'canceled'],
      ['REVOKED', 'canceled'],
      ['PAYERROR', 'failed'],
    ] as const) {
      api.next.push(signedOf(orderOf('R-1001', state)));
      assert.equal((await payment.get('R-1001')).status, expected, state);
    }
  });

  test('[payment-t261] answers without a valid signature are refused', async () => {
    const payment = await connected();
    const body = JSON.stringify(orderOf('R-1001'));
    const cases = [
      { body, headers: { 'content-type': 'application/json' } },
      { body, headers: { ...signedHeaders(`${body} `), 'content-type': 'application/json' } },
      {
        body,
        headers: { ...signedHeaders(body, 1_600_000_000), 'content-type': 'application/json' },
      },
      {
        body,
        headers: {
          ...signedHeaders(body, undefined, 'PUB_KEY_ID_OTHER'),
          'content-type': 'application/json',
        },
      },
      {
        body,
        headers: {
          ...signedHeaders(body),
          'wechatpay-signature': 'WECHATPAY/SIGNTEST/abc',
          'content-type': 'application/json',
        },
      },
    ];
    for (const reply of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('R-1001'));
      assert.ok(e instanceof PaymentProviderError, String(e));
      assert.equal(e.params['reason'], 'signature');
    }
  });

  test('[payment-t262] refused before the call', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['currency', payment.checkout({ ...ORDER, amount: { value: 1050, currency: 'USD' } })],
      ['reference', payment.checkout({ ...ORDER, reference: 'R-1' })],
      ['reference', payment.checkout({ ...ORDER, reference: 'R.1001.x' })],
      ['cancel-url', payment.checkout({ ...ORDER, cancelUrl: 'https://velo.example/cart' })],
      ['metadata', payment.checkout({ ...ORDER, metadata: { note: 'x'.repeat(200) } })],
      ['payment-id', payment.get('R.1')],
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
  test('[payment-t263] a payment and a refund, verified and decrypted', async () => {
    const payment = await connected();
    const [paid] = await payment.verify(notificationOf());
    testMatch.like(paid, {
      id: 'EV-2018022511223320873',
      type: 'TRANSACTION.SUCCESS',
      paymentId: 'R-1001',
      status: 'succeeded',
      amount: { value: 1050, currency: 'CNY' },
    });
    assert.equal(paid?.occurredAt?.toISOString(), '2026-11-21T02:00:00.000Z');
    const [refunded] = await payment.verify(
      notificationOf('REFUND.SUCCESS', {
        out_trade_no: 'R-1001',
        refund_id: '50000000382019052709732678859',
        refund_status: 'SUCCESS',
        amount: { total: 1050, refund: 300, payer_total: 1050, payer_refund: 300 },
      }),
    );
    testMatch.like(refunded, {
      type: 'REFUND.SUCCESS',
      paymentId: 'R-1001',
      refundId: '50000000382019052709732678859',
      amount: { value: 300 },
    });
    assert.equal(refunded?.status, undefined);
  });

  test('[payment-t264] refused: a changed body, another key, an old one, another serial, no headers', async () => {
    const payment = await connected();
    const valid = notificationOf();
    const headers = valid.headers as Readonly<Record<string, string>>;
    const cases = [
      { ...valid, body: `${String(valid.body)} ` },
      notificationOf(undefined, undefined, 1_600_000_000),
      { ...valid, headers: { ...headers, 'wechatpay-serial': 'PUB_KEY_ID_OTHER' } },
      { ...valid, headers: {} },
      // Signed, but encrypted with another key: the tag does not match.
      notificationOf(undefined, undefined, undefined, 'other000other111other222other333'),
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    const body = JSON.stringify({ id: 'x', resource: { algorithm: 'AEAD_AES_128_GCM' } });
    await assert.rejects(
      payment.verify({ headers: signedHeaders(body), body }),
      PaymentSignatureError,
    );
  });
});

describe('errors', () => {
  test('[payment-t265] the codes, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'SIGN_ERROR'), PaymentAuthenticationError],
      [errorOf(403, 'NO_AUTH'), PaymentAuthenticationError],
      [errorOf(404, 'ORDER_NOT_EXIST'), PaymentNotFoundError],
      [errorOf(429, 'FREQUENCY_LIMITED'), PaymentQuotaError],
      [errorOf(400, 'OUT_TRADE_NO_USED'), PaymentConflictError],
      [errorOf(400, 'ORDERPAID'), PaymentRejectedError],
      [errorOf(400, 'PARAM_ERROR'), PaymentRejectedError],
      [errorOf(500, 'SYSTEM_ERROR'), PaymentProviderError],
      [errorOf(503, 'UNKNOWN'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('R-1001'));
      assert.ok(e instanceof cls, `${JSON.stringify(reply.body)}: ${String(e)}`);
    }
    api.next.push(signedOf({ out_trade_no: 'R-1001' }));
    await assert.rejects(payment.get('R-1001'), PaymentProviderError);
  });

  test('[payment-t266] a server nothing listens on; missing or wrong keys', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('R-1001'), PaymentUnavailableError);
    const publicKey = new X509Certificate(SDK_TEST_CERTIFICATE).publicKey.export({
      type: 'spki',
      format: 'pem',
    });
    const cases: [Partial<PaymentWechatpayOptions>, string][] = [
      [{ apiV3Key: '' }, 'leyyo.payment.wechatpay.missing-credentials'],
      [{ apiV3Key: 'short' }, 'leyyo.payment.wechatpay.wrong-api-v3-key'],
      [{ privateKey: 'not a key' }, 'leyyo.payment.wechatpay.wrong-key'],
      [{ platformPublicKey: 'not a key' }, 'leyyo.payment.wechatpay.wrong-key'],
      [{ platformPublicKey: publicKey }, 'leyyo.payment.wechatpay.missing-public-key-id'],
    ];
    for (const [index, [extra, code]] of cases.entries()) {
      const none = PaymentWechatpay.named(`none-${String(index)}`)
        .configure({ ...KEYS, ...extra })
        .attach();
      assert.equal(await testTool.rejectionCodeOf(none.connect()), code);
    }
    // A public key with its id.
    payments.$testReset();
    const byKey = await connected({ platformPublicKey: publicKey, platformPublicKeyId: SERIAL });
    testMatch.like(await byKey.get('R-1001'), { status: 'succeeded' });
  });

  test('[payment-t267] the config and the address', () => {
    assert.equal(PAYMENT_WECHATPAY_CONFIG, 'leyyo.payment.wechatpay.PaymentWechatpayConfig');
    assert.equal(PAYMENT_WECHATPAY_BASE_URL, 'https://api.mch.weixin.qq.com');
    assert.equal(typeof PaymentWechatpayConfig, 'function');
  });

  test("[payment-t268] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(403, 'USER_ACCOUNT_ABNORMAL'));
    const e = await testTool.rejectionOf(payment.get('R-1001'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'USER_ACCOUNT_ABNORMAL');
  });
});

describe("signatures: the vectors of WeChat Pay's own SDK (wechatpay-go)", () => {
  test('[payment-t269] SHA256withRSA of "source" with the SDK\'s test key (utils/sign_test.go)', () => {
    assert.equal(paymentWechatpaySigner.sign(SDK_TEST_KEY, 'source'), SDK_TEST_SIGNATURE);
  });

  test('[payment-t270] the message and Authorization (core/auth/credentials/wechat_pay_credential_test.go)', () => {
    assert.equal(
      paymentWechatpaySigner.message(
        'POST',
        '/v3/certificates',
        '1624523846',
        'A1B2C3D4E5F6G7',
        'Hello World!\n',
      ),
      'POST\n/v3/certificates\n1624523846\nA1B2C3D4E5F6G7\nHello World!\n\n',
    );
    const authorization = paymentWechatpaySigner.authorization(
      { mchid: '1234567890', serialNo: '0123456789ABC', privateKey: SDK_TEST_KEY },
      'GET',
      '/v3/certificates',
      '1624523846',
      'A1B2C3D4E5F6G7',
      '',
    );
    const signature = paymentWechatpaySigner.sign(
      SDK_TEST_KEY,
      'GET\n/v3/certificates\n1624523846\nA1B2C3D4E5F6G7\n\n',
    );
    assert.equal(
      authorization,
      `WECHATPAY2-SHA256-RSA2048 mchid="1234567890",nonce_str="A1B2C3D4E5F6G7",signature="${signature}",timestamp="1624523846",serial_no="0123456789ABC"`,
    );
  });

  test('[payment-t271] a notification of the SDK: its signature and its AES-GCM resource (core/notify/notify_test.go)', () => {
    const body =
      '{"id":"3119dfba-e649-5eec-ab1e-3412bc4d2e17","create_time":"2021-06-24T16:37:26+08:00",' +
      '"resource_type":"encrypt-resource","event_type":"PAYSCORE.USER_OPEN_SERVICE","summary":"签约成功",' +
      '"resource":{"original_type":"payscore","algorithm":"AEAD_AES_256_GCM","ciphertext":"YDS3lKPaC4Y52Gf3uhft5qUBlIa8b428AWTtTauHQfQrRw+X1WpiuHIDy0vo1Vd6VEq67aVyqPdDYMkRVSDaZL3iZt' +
      'tevRMOoPKMifozg6XPWjIZumks/GpT48lI4NizyeaqLBokNebthah3o1H76qSlO9NkDjp9bzmKLEYYH9TEklFUpsvPqOTOcgSLgh21YJXYR' +
      '7dEBXFgRLiNIKRgO5JdXh1hccRUAlyVWxE54PXpnQ==","associated_data":"payscore","nonce":"Kj7QIyUiYx1q"}}';
    const signature =
      'tJHIiIS9eB2hAYstmAmbbD3ZE5LiIm/Ug5tuL4fC0YOFRWIHV39UFIZXC0e9Wl6lBu6sKvkqDkzpqzBsVHyXF' +
      'lbYZTOQrVdG4b6LfTnK4mikv9++ixJMd3vTf2yCqvBkh98zs3Ds5zsYQakzbcwhmw4fMJs4nPLws28H0UW9FjDR//rxELLwXvV1VEA1I' +
      'BLX70xptjL8hrfUjEE8kkry6yNJTHZRU8CAc7qHli2Ng1V1qb9ARbK8A3ThmFmPQvRGrapI/jS2laKKgYUmfdEdkNO6B2Cke5e8VTxY4' +
      '06ArAmQ90GAihDwIcb16TQMnzCMBoutnwZKNiKRACrFmtxw2Q==';
    const certificate = new X509Certificate(SDK_TEST_CERTIFICATE);
    assert.equal(certificate.serialNumber, SERIAL);
    const signed = {
      timestamp: '1624523846',
      nonce: 'EcZ9Cmy4Xyx1i6RlJQzLcCyEqDa26NBz',
      signature,
      body,
    };
    assert.equal(paymentWechatpaySigner.isValid(certificate.publicKey, signed), true);
    assert.equal(
      paymentWechatpaySigner.isValid(certificate.publicKey, { ...signed, body: `${body} ` }),
      false,
    );
    // The SDK's test key is 16 bytes (AES-128-GCM there); real APIv3 keys are 32 (AES-256-GCM).
    const resource = (JSON.parse(body) as { resource: { ciphertext: string; nonce: string } })
      .resource;
    assert.equal(
      paymentWechatpaySigner.decrypt('testMchAPIv3Key0', {
        ...resource,
        associatedData: 'payscore',
      }),
      '{"mchid":"1234567890","appid":"054aa7d7a2a54ab5898df65bd96f001c","create_time":"2020-06-30T12:12:00+08:00","out_contract_code":"21640bdbd08e473e828f3206a2741c6e"}',
    );
    assert.throws(() =>
      paymentWechatpaySigner.decrypt('testMchAPIv3Key1', {
        ...resource,
        associatedData: 'payscore',
      }),
    );
  });
});

describe('a change made, its read after it failed', () => {
  test('[payment-t562] a closed order that cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    api.next.push(signedOf(undefined, 204), errorOf(429, 'FREQUENCY_LIMITED'));
    const e = await testTool.rejectionOf(payment.cancel({ paymentId: 'R-1001' }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t583] a refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [() => payment.refund({ paymentId: 'R-1001' })]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});
