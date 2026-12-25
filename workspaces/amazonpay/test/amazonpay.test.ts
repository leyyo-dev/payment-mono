import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { constants, createHash, verify } from 'node:crypto';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentUnavailableError,
  PaymentUnsupportedError,
  PaymentOutcomeUnknownError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_AMAZONPAY_CONFIG,
  PAYMENT_AMAZONPAY_HOSTS,
  PaymentAmazonpay,
  PaymentAmazonpayConfig,
  paymentAmazonpaySigner,
  type PaymentAmazonpayOptions,
} from '@leyyo/payment-amazonpay';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CHARGE,
  chargeOf,
  DISPUTE,
  disputeOf,
  errorOf,
  isSigned,
  KEYS,
  PUBLIC_KEY,
  SESSION,
  sessionOf,
} from './amazonpay-api.ts';
import { CERT_URL, ipnOf, postOf, snsOf, SUBSCRIBE_URL, TOPIC } from './sns.ts';

const api = useFakeApi(answerOf);

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** An Amazon Pay connection to the fake, open. */
async function connected(extra: Partial<PaymentAmazonpayOptions> = {}): Promise<PaymentAmazonpay> {
  attachFetch();
  const payment = PaymentAmazonpay.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

const ORDER = {
  amount: { value: 1050, currency: 'USD' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/return',
  paymentMethod: SESSION,
};

describe('requests', () => {
  test('[payment-t58] create updates the session the button made and answers the redirect', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental, one day',
      cancelUrl: 'https://velo.example/cart',
      metadata: { channel: 'web' },
      capture: 'manual',
      idempotencyKey: 'order-1001',
    });
    const [request] = since(before);
    assert.equal(request?.method, 'PATCH');
    assert.equal(request.path, `/v2/checkoutSessions/${SESSION}`);
    assert.ok(isSigned(request));
    assert.equal(request.headers['x-amz-pay-region'], 'na');
    assert.equal(request.headers['x-amz-pay-host'], new URL(api.url()).host);
    assert.match(String(request.headers['x-amz-pay-date']), /^\d{8}T\d{6}Z$/);
    // Not on a PATCH, as Amazon Pay recommends.
    assert.equal(request.headers['x-amz-pay-idempotency-key'], undefined);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      webCheckoutDetails: {
        checkoutResultReturnUrl: 'https://velo.example/return',
        checkoutCancelUrl: 'https://velo.example/cart',
      },
      paymentDetails: {
        paymentIntent: 'Authorize',
        canHandlePendingAuthorization: false,
        chargeAmount: { amount: '10.50', currencyCode: 'USD' },
      },
      merchantMetadata: {
        merchantReferenceId: 'R-1001',
        noteToBuyer: 'Bike rental, one day',
        customInformation: '{"channel":"web"}',
      },
    });
    testMatch.like(made, {
      id: SESSION,
      status: 'requires-action',
      providerStatus: 'Open',
      amount: { value: 1050, currency: 'USD' },
      reference: 'R-1001',
      action: { kind: 'redirect', url: `https://pay.amazon.com/redirect/checkoutId-${SESSION}` },
    });
  });

  test('[payment-t59] capture completes an open session, then reads its charge', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(sessionOf('Open'));
    const captured = await payment.capture({ paymentId: SESSION, idempotencyKey: 'complete-1' });
    testMatch.like(captured, {
      id: SESSION,
      status: 'succeeded',
      capturedAmount: { value: 1050, currency: 'USD' },
    });
    const [read, complete, charge] = since(before);
    assert.equal(read?.method, 'GET');
    assert.equal(complete?.path, `/v2/checkoutSessions/${SESSION}/complete`);
    testMatch.same(complete.body, { chargeAmount: { amount: '10.50', currencyCode: 'USD' } });
    // A key with a dash: the first 32 hex digits of its SHA-256, the same on every repeat.
    assert.equal(
      complete.headers['x-amz-pay-idempotency-key'],
      createHash('sha256').update('complete-1').digest('hex').slice(0, 32),
    );
    assert.ok(isSigned(complete));
    assert.equal(charge?.path, `/v2/charges/${CHARGE}`);
  });

  test('[payment-t60] capture, cancel and refund of a charge, by the session or by its id', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(sessionOf('Completed'), chargeOf('Authorized'));
    testMatch.like(await payment.capture({ paymentId: SESSION, idempotencyKey: 'cap1' }), {
      id: SESSION,
      status: 'succeeded',
    });
    testMatch.like(
      await payment.capture({ paymentId: CHARGE, amount: { value: 900, currency: 'USD' } }),
      { id: CHARGE, capturedAmount: { value: 900 } },
    );
    testMatch.like(await payment.cancel({ paymentId: CHARGE }), {
      status: 'canceled',
      providerStatus: 'Canceled/MerchantCanceled',
    });
    const refund = await payment.refund({ paymentId: SESSION, idempotencyKey: 'refund1' });
    testMatch.like(refund, {
      paymentId: SESSION,
      status: 'pending',
      providerStatus: 'RefundInitiated',
      amount: { value: 1050, currency: 'USD' },
    });
    const part = await payment.refund({
      paymentId: CHARGE,
      amount: { value: 300, currency: 'USD' },
    });
    testMatch.like(part, { amount: { value: 300 } });
    const sent = since(before);
    // A partial capture and a partial refund read the charge's currency first.
    const [, read, capture, captureRead, capture2, cancel, , , refunding, refundRead, refunding2] =
      sent;
    assert.equal(captureRead?.path, `/v2/charges/${CHARGE}`);
    assert.equal(refundRead?.path, `/v2/charges/${CHARGE}`);
    assert.equal(read?.path, `/v2/charges/${CHARGE}`);
    assert.equal(capture?.path, `/v2/charges/${CHARGE}/capture`);
    testMatch.same(capture.body, { captureAmount: { amount: '10.50', currencyCode: 'USD' } });
    assert.equal(capture.headers['x-amz-pay-idempotency-key'], 'cap1');
    testMatch.same(capture2?.body, { captureAmount: { amount: '9.00', currencyCode: 'USD' } });
    assert.equal(cancel?.method, 'DELETE');
    assert.equal(cancel.path, `/v2/charges/${CHARGE}/cancel`);
    assert.ok(isSigned(cancel));
    assert.equal(refunding?.path, '/v2/refunds');
    testMatch.same(refunding.body, {
      chargeId: CHARGE,
      refundAmount: { amount: '10.50', currencyCode: 'USD' },
    });
    assert.equal(refunding.headers['x-amz-pay-idempotency-key'], 'refund1');
    testMatch.same(refunding2?.body, {
      chargeId: CHARGE,
      refundAmount: { amount: '3.00', currencyCode: 'USD' },
    });
  });

  test('[payment-t61] get: an open session, a complete one with its charge, the states of a charge', async () => {
    const payment = await connected();
    api.next.push(sessionOf('Open'));
    testMatch.like(await payment.get(SESSION), { id: SESSION, status: 'requires-action' });
    testMatch.like(await payment.get(SESSION), {
      id: SESSION,
      status: 'succeeded',
      reference: 'R-1001',
    });
    api.next.push(
      sessionOf('Canceled', { statusDetails: { state: 'Canceled', reasonCode: 'Expired' } }),
    );
    testMatch.like(await payment.get(SESSION), { status: 'expired' });
    api.next.push(
      sessionOf('Canceled', { statusDetails: { state: 'Canceled', reasonCode: 'BuyerCanceled' } }),
    );
    testMatch.like(await payment.get(SESSION), { status: 'canceled' });
    for (const [state, reason, extra, expected] of [
      ['Authorized', null, {}, 'authorized'],
      ['AuthorizationInitiated', null, {}, 'pending'],
      ['CaptureInitiated', null, {}, 'pending'],
      ['Declined', 'HardDeclined', {}, 'failed'],
      ['Canceled', 'ExpiredUnused', {}, 'expired'],
      ['Captured', null, { refundedAmount: { amount: '10.50', currencyCode: 'USD' } }, 'refunded'],
      [
        'Captured',
        null,
        { refundedAmount: { amount: '1.00', currencyCode: 'USD' } },
        'partially-refunded',
      ],
    ] as const) {
      api.next.push(chargeOf(state, { ...extra, statusDetails: { state, reasonCode: reason } }));
      assert.equal((await payment.get(CHARGE)).status, expected, `${state} ${String(reason)}`);
    }
  });

  test('[payment-t62] refused before the call; a session without a charge; idempotency keys', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: undefined })],
      ['payment-method', payment.create({ ...ORDER, paymentMethod: 'tok_visa' })],
      ['return-url', payment.create({ ...ORDER, returnUrl: undefined })],
      ['payment-id', payment.get('pay-1')],
      ['payment-id', payment.refund({ paymentId: 'pay-1' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    await assert.rejects(payment.checkout({ ...ORDER }), PaymentUnsupportedError);
    assert.equal(api.requests().length, before);
    api.next.push(sessionOf('Open'));
    const e = await testTool.rejectionOf(payment.cancel({ paymentId: SESSION }));
    assert.ok(e instanceof PaymentRejectedError, String(e));
    assert.equal(e.params['reason'], 'no-charge');
    api.next.push(
      sessionOf('Completed'),
      chargeOf('Captured', { refundedAmount: { amount: '10.50', currencyCode: 'USD' } }),
    );
    await assert.rejects(payment.refund({ paymentId: SESSION }), PaymentRejectedError);
  });
});

describe('disputes', () => {
  test('[payment-t480] a dispute is read from the Dispute API and mapped by its state, its reason and its resolution', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(disputeOf());
    const dispute = await payment.getDispute(DISPUTE);
    const [request] = since(before);
    assert.equal(
      `${String(request?.method)} ${String(request?.path)}`,
      `GET /v2/disputes/${DISPUTE}`,
    );
    assert.ok(request !== undefined && isSigned(request));
    testMatch.same(dispute, {
      id: DISPUTE,
      paymentId: CHARGE,
      status: 'needs-response',
      providerStatus: 'ActionRequired',
      amount: { value: 1050, currency: 'USD' },
      reason: 'ProductNotReceived',
      respondBy: new Date('2026-12-31T18:00:00Z'),
    });
    const cases: readonly (readonly [string, Readonly<Record<string, unknown>>, string])[] = [
      ['ActionRequired', { reasonCode: 'MerchantAdditionalEvidencesRequired' }, 'needs-response'],
      ['ActionRequired', { reasonCode: 'BuyerAdditionalEvidencesRequired' }, 'under-review'],
      ['UnderReview', {}, 'under-review'],
      ['Resolved', { reasonCode: 'MerchantAcceptedDispute', resolution: 'BuyerWon' }, 'lost'],
      ['Resolved', { reasonCode: 'BuyerCancelled', resolution: 'MerchantWon' }, 'won'],
      ['Closed', { reasonCode: 'InvestigatorResolved', resolution: 'MerchantWon' }, 'won'],
      ['Closed', { reasonCode: 'InvestigatorResolved', resolution: 'BuyerWon' }, 'lost'],
      // Not told who keeps the money: left open.
      ['Resolved', { reasonCode: 'InvestigatorResolved', resolution: 'NoFault' }, 'under-review'],
      ['Escalated', {}, 'under-review'],
    ];
    for (const [state, details, status] of cases) {
      api.next.push(disputeOf(state, details));
      const read = await payment.getDispute(DISPUTE);
      assert.equal(read.status, status, `${state} ${JSON.stringify(details)}`);
      assert.equal(read.providerStatus, state);
      // The deadline matters only while the merchant may answer.
      assert.equal(read.respondBy !== undefined, status === 'needs-response');
    }
    api.next.push(disputeOf('ActionRequired', {}, { merchantResponseDeadline: 'soon' }));
    assert.equal((await payment.getDispute(DISPUTE)).respondBy, undefined);
    api.next.push({ body: { disputeId: DISPUTE } });
    await assert.rejects(payment.getDispute(DISPUTE), PaymentProviderError);
    api.next.push(errorOf(404, 'ResourceNotFound'));
    await assert.rejects(payment.getDispute('P01-0000000-0000000-B000000'), PaymentNotFoundError);
  });

  test('[payment-t481] an accepted dispute is a PATCH to Resolved for the buyer, a contested one a text of the type Other; the dispute is read after', async () => {
    const payment = await connected();
    let before = api.requests().length;
    const accepted = await payment.answerDispute({
      disputeId: DISPUTE,
      action: 'accept',
      idempotencyKey: 'accept1',
    });
    let requests = since(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      [`PATCH /v2/disputes/${DISPUTE}`, `GET /v2/disputes/${DISPUTE}`],
    );
    // A PATCH goes without the key, as every PATCH of the driver.
    assert.equal(requests[0]?.headers['x-amz-pay-idempotency-key'], undefined);
    testMatch.same(requests[0]?.body, {
      statusDetails: {
        state: 'Resolved',
        reasonCode: 'MerchantAcceptedDispute',
        resolution: 'BuyerWon',
      },
    });
    testMatch.like(accepted, { id: DISPUTE, status: 'lost', providerStatus: 'Resolved' });
    before = api.requests().length;
    const contested = await payment.answerDispute({
      disputeId: DISPUTE,
      action: 'contest',
      evidence: 'The bike was handed over on the day.',
      idempotencyKey: 'contest1',
    });
    requests = since(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      [`POST /v2/disputes/${DISPUTE}/contest`, `GET /v2/disputes/${DISPUTE}`],
    );
    assert.equal(requests[0]?.headers['x-amz-pay-idempotency-key'], 'contest1');
    testMatch.same(requests[0].body, {
      merchantEvidences: [
        { evidenceType: 'Other', evidenceText: 'The bike was handed over on the day.' },
      ],
    });
    testMatch.like(contested, {
      id: DISPUTE,
      status: 'under-review',
      providerStatus: 'UnderReview',
    });
    // A failed contest names the key to repeat it with.
    api.next.push(errorOf(500, 'InternalServerError'));
    const e = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: DISPUTE,
        action: 'contest',
        evidence: 'The bike was handed over on the day.',
        idempotencyKey: 'contest2',
      }),
    );
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.params['idempotencyKey'], 'contest2');
  });
});

describe('errors', () => {
  test('[payment-t63] the reason codes, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(403, 'InvalidRequestSignature'), PaymentAuthenticationError],
      [errorOf(401, 'UnauthorizedAccess'), PaymentAuthenticationError],
      [errorOf(404, 'ResourceNotFound'), PaymentNotFoundError],
      [errorOf(429, 'TooManyRequests'), PaymentQuotaError],
      [errorOf(400, 'DuplicateIdempotencyKey'), PaymentConflictError],
      [errorOf(400, 'HardDeclined'), PaymentDeclinedError],
      [errorOf(422, 'TransactionAmountExceeded'), PaymentRejectedError],
      [errorOf(400, 'InvalidParameterValue'), PaymentRejectedError],
      [errorOf(500, 'InternalServerError'), PaymentProviderError],
      [errorOf(503, 'ServiceUnavailable'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get(CHARGE));
      assert.ok(e instanceof cls, `${JSON.stringify(reply.body)}: ${String(e)}`);
    }
    api.next.push({ body: { chargeId: CHARGE } });
    await assert.rejects(payment.get(CHARGE), PaymentProviderError);
  });

  test('[payment-t64] a server nothing listens on; missing or wrong keys and settings', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get(CHARGE), PaymentUnavailableError);
    const cases: [Partial<PaymentAmazonpayOptions>, string][] = [
      [{ privateKey: '' }, 'leyyo.payment.amazonpay.missing-credentials'],
      [{ privateKey: 'not a key' }, 'leyyo.payment.amazonpay.wrong-key'],
      [{ region: 'us' as 'na' }, 'leyyo.payment.amazonpay.wrong-region'],
      [{ isSandbox: false }, 'leyyo.payment.amazonpay.wrong-environment'],
    ];
    for (const [index, [extra, code]] of cases.entries()) {
      const none = PaymentAmazonpay.named(`none-${String(index)}`)
        .configure({ ...KEYS, ...extra })
        .attach();
      assert.equal(await testTool.rejectionCodeOf(none.connect()), code);
    }
  });

  test('[payment-t65] the environment in the path: a key id without a prefix', async () => {
    const before = api.requests().length;
    for (const [isSandbox, prefix] of [
      [true, '/sandbox/v2/'],
      [undefined, '/live/v2/'],
    ] as const) {
      const payment = await connected({
        publicKeyId: 'AHEGSJCM3L2S637RBGABLAFW',
        ...(isSandbox === undefined ? {} : { isSandbox }),
      });
      api.next.push(chargeOf());
      await payment.get(CHARGE);
      assert.ok(api.requests().at(-1)?.path.startsWith(prefix));
      payments.$testReset();
    }
    assert.equal(api.requests().length, before + 2);
  });

  test('[payment-t66] the config and the hosts', () => {
    assert.equal(PAYMENT_AMAZONPAY_CONFIG, 'leyyo.payment.amazonpay.PaymentAmazonpayConfig');
    testMatch.same(PAYMENT_AMAZONPAY_HOSTS, {
      na: 'pay-api.amazon.com',
      eu: 'pay-api.amazon.eu',
      jp: 'pay-api.amazon.jp',
    });
    assert.equal(typeof PaymentAmazonpayConfig, 'function');
  });

  test("[payment-t67] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(400, 'HardDeclined'));
    const e = await testTool.rejectionOf(payment.get(CHARGE));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'HardDeclined');
  });
});

describe('notifications', () => {
  test('[payment-t356] an SNS notification of a charge: certificate fetched once, the charge read', async () => {
    const payment = await connected({ snsBaseUrl: api.url() });
    const before = api.requests().length;
    const [event] = await payment.verify(ipnOf('CHARGE', CHARGE));
    testMatch.like(event, {
      id: 'n-1',
      type: 'CHARGE.STATE_CHANGE',
      paymentId: CHARGE,
      status: 'succeeded',
      amount: { currency: 'USD' },
    });
    const [refund] = await payment.verify(ipnOf('REFUND', 'S01-5105180-3221187-R022311'));
    testMatch.like(refund, {
      type: 'REFUND.STATE_CHANGE',
      refundId: 'S01-5105180-3221187-R022311',
      paymentId: CHARGE,
      amount: { value: 300, currency: 'USD' },
    });
    assert.equal(event?.paymentId, CHARGE);
    const [permission] = await payment.verify(ipnOf('CHARGE_PERMISSION', 'S01-5105180-3221187'));
    testMatch.same(permission, { id: 'n-1', type: 'CHARGE_PERMISSION.STATE_CHANGE' });
    // SignatureVersion 1 (SHA1withRSA) too.
    const v1 = snsOf(
      { Type: 'Notification', Message: '{"ObjectType":"OTHER","ObjectId":"x"}' },
      '1',
    );
    testMatch.like((await payment.verify(postOf(v1)))[0], { type: 'OTHER.STATE_CHANGE' });
    testMatch.same(
      since(before).map((r) => `${r.method} ${r.path}`),
      [
        // The certificate once, then cached.
        'GET /SimpleNotificationService-velo.pem',
        `GET /v2/charges/${CHARGE}`,
        'GET /v2/refunds/S01-5105180-3221187-R022311',
      ],
    );
  });

  /** A forged notification whose certificate is asked from `url`. */
  const forgedOf = (url: string): Parameters<PaymentAmazonpay['verify']>[0] =>
    postOf({ ...snsOf({ Type: 'Notification', Message: '{}' }), SigningCertURL: url });

  test('[payment-t553] ever-new certificate names fetch 20 a minute at most, and never lock out a certificate that is kept', async () => {
    const payment = await connected({ snsBaseUrl: api.url() });
    await payment.verify(ipnOf('OTHER', 'x'));
    const before = api.requests().length;
    api.next.push(...Array.from({ length: 60 }, () => ({ status: 404 })));
    let last: unknown;
    for (let index = 0; index < 60; index++) {
      last = await testTool.rejectionOf(
        payment.verify(forgedOf(CERT_URL.replace('velo', `n${String(index)}`))),
      );
    }
    api.next.length = 0;
    // The genuine one above took one of them.
    assert.equal(since(before).length, 19);
    // A 5xx: SNS sends a genuine notification under a new certificate again.
    assert.ok(last instanceof PaymentProviderError, String(last));
    assert.equal(last.params['reason'], 'certificate-fetch');
    assert.equal((await payment.verify(ipnOf('OTHER', 'x'))).length, 1);
  });

  test('[payment-t547] a certificate that cannot be fetched never takes an optional connection down, and is not asked again at once', async () => {
    attachFetch();
    const payment = PaymentAmazonpay.create()
      .configure({ ...KEYS, baseUrl: api.url(), snsBaseUrl: api.url() })
      .optional()
      .attach();
    await payment.connect();
    const before = api.requests().length;
    api.next.push({ status: 503 });
    const forged = forgedOf(CERT_URL.replace('velo', 'f0'));
    for (let round = 0; round < 3; round++) {
      const e = await testTool.rejectionOf(payment.verify(forged));
      // A 5xx, so SNS sends a genuine one again; a 4xx would end its tries.
      assert.ok(e instanceof PaymentProviderError, String(e));
      assert.equal(e.params['reason'], 'certificate-fetch');
      assert.equal((await payment.get(CHARGE)).id, CHARGE);
    }
    assert.equal(since(before).filter((r) => r.path.endsWith('.pem')).length, 1);
    // A certificate SNS does not have, or a file that is none.
    for (const [name, reply] of [
      ['f1', { status: 404 }],
      ['f2', { body: 'no certificate' }],
    ] as const) {
      api.next.push(reply);
      const start = api.requests().length;
      for (let round = 0; round < 3; round++) {
        const e = await testTool.rejectionOf(
          payment.verify(forgedOf(CERT_URL.replace('velo', name))),
        );
        assert.ok(e instanceof PaymentSignatureError, String(e));
        assert.equal(e.params['reason'], 'certificate');
      }
      assert.equal(since(start).length, 1, name);
    }
  });

  test('[payment-t548] concurrent notifications ask for a certificate once; a name that is no SNS region or file is not fetched', async () => {
    const payment = await connected({ snsBaseUrl: api.url() });
    const before = api.requests().length;
    await Promise.all(Array.from({ length: 5 }, () => payment.verify(ipnOf('OTHER', 'x'))));
    assert.equal(since(before).length, 1);
    const sent = api.requests().length;
    for (const url of [
      'https://sns.velo1234.amazonaws.com/SimpleNotificationService-velo.pem',
      'https://sns.us-east-1.amazonaws.com/other/file.pem',
      `${CERT_URL}?n=1`,
    ]) {
      const e = await testTool.rejectionOf(payment.verify(forgedOf(url)));
      assert.ok(e instanceof PaymentSignatureError, String(e));
      assert.equal(e.params['reason'], 'certificate-url', url);
    }
    assert.equal(api.requests().length, sent);
  });

  test('[payment-t357] a subscription is confirmed by its SubscribeURL on an SNS host', async () => {
    const payment = await connected({ snsBaseUrl: api.url() });
    const before = api.requests().length;
    const confirmation = snsOf({
      Type: 'SubscriptionConfirmation',
      Message: 'You have chosen to subscribe to the topic.',
      SubscribeURL: SUBSCRIBE_URL,
      Token: 't-1',
    });
    testMatch.same(await payment.verify(postOf(confirmation)), [
      { id: 'm-1', type: 'SubscriptionConfirmation' },
    ]);
    const [request] = since(before).filter((r) => r.path === '/');
    assert.equal(request?.method, 'GET');
    const elsewhere = snsOf({
      Type: 'SubscriptionConfirmation',
      Message: 'x',
      SubscribeURL: 'https://evil.example/?Action=ConfirmSubscription',
      Token: 't-1',
    });
    const e = await testTool.rejectionOf(payment.verify(postOf(elsewhere)));
    assert.ok(e instanceof PaymentSignatureError);
    assert.equal(e.params['reason'], 'subscribe-url');
  });

  test('[payment-t358] refused: a changed field, a certificate off SNS, another topic, no type header', async () => {
    const payment = await connected({ snsBaseUrl: api.url(), snsTopicArns: `${TOPIC}, arn:x` });
    const signed = snsOf({ Type: 'Notification', Message: '{"ObjectType":"CHARGE"}' });
    const cases: [string, Parameters<PaymentAmazonpay['verify']>[0]][] = [
      ['signature', postOf({ ...signed, Message: '{"ObjectType":"REFUND"}' })],
      [
        'certificate-url',
        postOf(
          snsOf({
            Type: 'Notification',
            Message: '{}',
            SigningCertURL: 'https://evil.example/SimpleNotificationService-velo.pem',
          }),
        ),
      ],
      [
        'certificate-url',
        postOf(
          snsOf({
            Type: 'Notification',
            Message: '{}',
            SigningCertURL: CERT_URL.replace('https', 'http'),
          }),
        ),
      ],
      ['topic', postOf(snsOf({ Type: 'Notification', Message: '{}', TopicArn: 'arn:other' }))],
      ['signature-version', postOf({ ...signed, SignatureVersion: '3' })],
      ['message-type', { headers: {}, body: JSON.stringify(signed) }],
      ['payload', { headers: { 'x-amz-sns-message-type': 'Notification' }, body: 'not json' }],
      ['type', postOf({ ...signed, Type: 'Other' })],
    ];
    for (const [reason, notification] of cases) {
      const e = await testTool.rejectionOf(payment.verify(notification));
      assert.ok(e instanceof PaymentSignatureError, `${reason}: ${String(e)}`);
      assert.equal(e.params['reason'], reason);
    }
  });
});

describe('signatures', () => {
  test("[payment-t68] the canonical request in the layout of Amazon Pay's example (Signing requests)", () => {
    const canonical = paymentAmazonpaySigner.canonicalRequest({
      method: 'POST',
      path: '/live/v2/checkoutSessions',
      query: '',
      headers: {
        'x-amz-pay-region': 'na',
        Accept: 'application/json',
        'content-type': ' application/json ',
        'x-amz-pay-date': '20190923T231908Z',
        'x-amz-pay-host': 'pay-api.amazon.com',
        'x-amz-pay-idempotency-key': 'cllHyiNvS8cJ8Zas',
      },
      body: '',
    });
    assert.equal(
      canonical,
      [
        'POST',
        '/live/v2/checkoutSessions',
        '',
        'accept:application/json',
        'content-type:application/json',
        'x-amz-pay-date:20190923T231908Z',
        'x-amz-pay-host:pay-api.amazon.com',
        'x-amz-pay-idempotency-key:cllHyiNvS8cJ8Zas',
        'x-amz-pay-region:na',
        '',
        'accept;content-type;x-amz-pay-date;x-amz-pay-host;x-amz-pay-idempotency-key;x-amz-pay-region',
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      ].join('\n'),
    );
    assert.equal(
      paymentAmazonpaySigner
        .canonicalRequest({
          method: 'GET',
          path: '/v2/x',
          query: 'b=2&a=x%20y&a=(1)',
          headers: {},
          body: '',
        })
        .split('\n')[2],
      'a=%281%29&a=x%20y&b=2',
    );
  });

  test('[payment-t69] the signature verifies with the public key (RSASSA-PSS, salt 32)', async () => {
    const signer = paymentAmazonpaySigner.signer(
      () => ({ ...KEYS, host: 'pay-api.amazon.com' }),
      () => new Date('2019-09-23T23:19:08.123Z'),
    );
    const headers = await signer({
      method: 'POST',
      url: 'https://pay-api.amazon.com/v2/refunds',
      headers: { 'X-Amz-Pay-Idempotency-Key': 'abc', 'Content-Type': 'application/json' },
      body: new TextEncoder().encode('{"a":1}'),
      isStreamBody: false,
    });
    assert.equal(headers['x-amz-pay-date'], '20190923T231908Z');
    const signedHeaders = /SignedHeaders=([^,]+),/.exec(String(headers['authorization']))?.[1];
    assert.equal(
      signedHeaders,
      'accept;content-type;x-amz-pay-date;x-amz-pay-host;x-amz-pay-idempotency-key;x-amz-pay-region',
    );
    const canonical = paymentAmazonpaySigner.canonicalRequest({
      method: 'POST',
      path: '/v2/refunds',
      query: '',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-amz-pay-date': '20190923T231908Z',
        'x-amz-pay-host': 'pay-api.amazon.com',
        'x-amz-pay-idempotency-key': 'abc',
        'x-amz-pay-region': 'na',
      },
      body: '{"a":1}',
    });
    const signature = /Signature=(.+)$/.exec(String(headers['authorization']))?.[1];
    assert.ok(
      verify(
        'sha256',
        Buffer.from(paymentAmazonpaySigner.stringToSign(canonical)),
        { key: PUBLIC_KEY, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
        Buffer.from(String(signature), 'base64'),
      ),
    );
  });

  test("[payment-t70] the button payload, signed with the connection's key", async () => {
    const payment = await connected();
    const payload =
      '{"webCheckoutDetails":{"checkoutReviewReturnUrl":"https://velo.example/review"},"storeId":"amzn1.application-oa2-client.velo"}';
    const signature = payment.signPayload(payload);
    const toSign = `AMZN-PAY-RSASSA-PSS-V2\n${createHash('sha256').update(payload).digest('hex')}`;
    assert.ok(
      verify(
        'sha256',
        Buffer.from(toSign),
        { key: PUBLIC_KEY, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 },
        Buffer.from(signature, 'base64'),
      ),
    );
    await payment.close();
    assert.throws(() => payment.signPayload(payload), PaymentUnavailableError);
  });
});

describe('a capture asked again, or half told', () => {
  test('[payment-t556] a capture asked again answers the captured charge and captures nothing more', async () => {
    const payment = await connected();
    for (const amount of [undefined, { value: 1050, currency: 'USD' }]) {
      const before = api.requests().length;
      const again = await payment.capture({ paymentId: SESSION, amount, idempotencyKey: 'c1' });
      testMatch.like(again, { id: SESSION, status: 'succeeded', capturedAmount: { value: 1050 } });
      assert.equal(since(before).filter((r) => r.method === 'POST').length, 0);
    }
    // Another amount is another capture: Amazon Pay decides.
    const before = api.requests().length;
    await payment.capture({ paymentId: SESSION, amount: { value: 900, currency: 'USD' } });
    assert.equal(since(before).filter((r) => r.path.endsWith('/capture')).length, 1);
  });

  test('[payment-t563] a completed session whose charge cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    api.next.push(sessionOf('Open'), sessionOf('Completed'), errorOf(429, 'TooManyRequests'));
    const e = await testTool.rejectionOf(payment.capture({ paymentId: SESSION }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'not-read-back');
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t577] a capture, a cancel or a refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.capture({ paymentId: SESSION }),
      () => payment.cancel({ paymentId: SESSION }),
      () => payment.refund({ paymentId: SESSION }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
    // An answer without what the change needs of it: still nothing was sent.
    const before = api.requests().length;
    api.next.push({
      status: 200,
      body: { checkoutSessionId: SESSION, statusDetails: { state: 'Open' } },
    });
    const e = await testTool.rejectionOf(payment.capture({ paymentId: SESSION }));
    assert.ok(e instanceof PaymentProviderError, String(e));
    assert.equal(api.requests().length - before, 1);
  });
});

describe('a dispute answered, its read after it failed', () => {
  test('[payment-t591] an answer the provider took whose dispute cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    for (const status of [404, 429]) {
      const before = api.requests().length;
      api.next.push({ status: 200, body: {} }, { status, body: {} });
      const e = await testTool.rejectionOf(
        payment.answerDispute({ disputeId: 'P01-DISPUTE', action: 'accept' }),
      );
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
      assert.equal(api.requests().length - before, 2);
    }
  });
});

describe('a full refund asked again after its answer was lost', () => {
  test('[payment-t598] with its own key, nothing left is an unknown outcome, since the refund may be the one of the key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const refunded = { refundedAmount: { amount: '10.50', currencyCode: 'USD' } };
    api.next.push(chargeOf('Captured', refunded));
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: CHARGE, idempotencyKey: 'refund-7' }),
    );
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'nothing-left', op: 'refund', idempotencyKey: 'refund-7' });
    // Nothing is sent a second time.
    assert.deepEqual(
      api
        .requests()
        .slice(before)
        .filter((r) => r.method === 'POST'),
      [],
    );
  });

  test('[payment-t607] a charge of which nothing was captured is refused, not an unknown outcome', async () => {
    const payment = await connected();
    const captureAmount = { amount: '0.00', currencyCode: 'USD' };
    api.next.push(chargeOf('Authorized', { captureAmount }));
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: CHARGE, idempotencyKey: 'refund-7' }),
    );
    assert.ok(e instanceof PaymentRejectedError, String(e));
    assert.equal(e.params['reason'], 'not-captured');
  });
});
