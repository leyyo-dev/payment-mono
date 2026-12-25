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
  PaymentUnsupportedError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import {
  PAYMENT_ADYEN_API_VERSION,
  PAYMENT_ADYEN_CONFIG,
  PAYMENT_ADYEN_TEST_URL,
  PaymentAdyen,
  PaymentAdyenConfig,
  type PaymentAdyenOptions,
} from '@leyyo/payment-adyen';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CARD,
  errorOf,
  EXAMPLE_HMAC_KEY,
  itemOf,
  KEYS,
  notificationOf,
  storedOf,
} from './adyen-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** An Adyen connection to the fake, open. */
async function connected(extra: Partial<PaymentAdyenOptions> = {}): Promise<PaymentAdyen> {
  attachFetch();
  const payment = PaymentAdyen.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
  returnUrl: 'https://velo.example/done',
};

describe('requests', () => {
  test('[payment-t45] a payment of Drop-in: X-API-Key, the idempotency key, a manual capture', async () => {
    const before = api.requests().length;
    const payment = await connected();
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      customer: { email: 'rider@velo.example', ip: '192.0.2.10' },
      metadata: { channel: 'web' },
      locale: 'en-US',
      capture: 'manual',
      paymentMethod: CARD,
      idempotencyKey: 'order-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, `/${PAYMENT_ADYEN_API_VERSION}/payments`);
    assert.equal(request.headers['x-api-key'], 'velo-api-key');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers['idempotency-key'], 'order-1001');
    testMatch.same(request.body, {
      merchantAccount: 'VeloECOM',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      shopperEmail: 'rider@velo.example',
      shopperIP: '192.0.2.10',
      shopperLocale: 'en-US',
      metadata: { channel: 'web' },
      paymentMethod: JSON.parse(CARD) as unknown,
      returnUrl: 'https://velo.example/done',
      channel: 'Web',
      additionalData: { manualCapture: 'true' },
    });
    testMatch.like(made, { id: 'PSP1', status: 'authorized', reference: 'R-1001' });
  });

  test('[payment-t46] a session of Hosted Checkout with its lines', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const expiresAt = new Date(Date.now() + 2 * 3_600_000);
    const checkout = await payment.checkout({
      ...ORDER,
      expiresAt,
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v72/sessions');
    testMatch.like(request.body, {
      mode: 'hosted',
      returnUrl: 'https://velo.example/done',
      expiresAt: expiresAt.toISOString(),
      lineItems: [
        { id: 'bike', description: 'City bike', quantity: 2, amountIncludingTax: 300 },
        { description: 'Helmet', quantity: 1, amountIncludingTax: 450 },
      ],
    });
    assert.ok(checkout.url.startsWith('https://checkoutshopper-test.adyen.com/'));
  });

  test('[payment-t47] captures and refunds are received modifications with their amounts', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const captured = await payment.capture({
      paymentId: 'PSP7',
      amount: { value: 900, currency: 'EUR' },
    });
    const refund = await payment.refund({
      paymentId: 'PSP7',
      amount: { value: 300, currency: 'EUR' },
      reference: 'RF-1',
      reason: 'damaged bike',
    });
    const [capture, refunded] = api.requests().slice(before);
    assert.equal(capture?.path, '/v72/payments/PSP7/captures');
    testMatch.same(capture.body, {
      merchantAccount: 'VeloECOM',
      amount: { value: 900, currency: 'EUR' },
    });
    assert.equal(refunded?.path, '/v72/payments/PSP7/refunds');
    testMatch.same(refunded.body, {
      merchantAccount: 'VeloECOM',
      amount: { value: 300, currency: 'EUR' },
      reference: 'RF-1',
    });
    testMatch.like(captured, { id: 'PSP7', status: 'pending', providerStatus: 'received' });
    testMatch.like(refund, { paymentId: 'PSP7', status: 'pending', amount: { value: 300 } });
    await assert.rejects(payment.get('PSP7'), PaymentUnsupportedError);
  });

  test('[payment-t384] a cancel and a refund of the whole payment are received without an amount', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const canceled = await payment.cancel({ paymentId: 'PSP7', idempotencyKey: 'cancel-7' });
    const reversal = await payment.refund({
      paymentId: 'PSP8',
      reference: 'RF-2',
      idempotencyKey: 'reverse-8',
    });
    const [cancel, reverse] = api.requests().slice(before);
    assert.equal(
      `${String(cancel?.method)} ${String(cancel?.path)}`,
      'POST /v72/payments/PSP7/cancels',
    );
    assert.equal(cancel?.headers['idempotency-key'], 'cancel-7');
    testMatch.same(cancel.body, { merchantAccount: 'VeloECOM' });
    assert.equal(
      `${String(reverse?.method)} ${String(reverse?.path)}`,
      'POST /v72/payments/PSP8/reversals',
    );
    assert.equal(reverse?.headers['idempotency-key'], 'reverse-8');
    // A reversal is always the whole payment: no amount goes, none comes back.
    testMatch.same(reverse.body, { merchantAccount: 'VeloECOM', reference: 'RF-2' });
    testMatch.same(canceled, { id: 'PSP7', status: 'pending', providerStatus: 'received' });
    testMatch.same(reversal, {
      id: reversal.id,
      paymentId: 'PSP8',
      status: 'pending',
      providerStatus: 'received',
    });
    assert.ok(reversal.id.startsWith('MOD'));
    api.next.push({ status: 201, body: { paymentPspReference: 'PSP8', status: 'received' } });
    await assert.rejects(payment.refund({ paymentId: 'PSP8' }), PaymentOutcomeUnknownError);
  });

  test("[payment-t48] Adyen's own digits: CLP and ISK times 100, IDR and CVE without decimals", async () => {
    const payment = await connected();
    const before = api.requests().length;
    for (const amount of [
      { value: 5000, currency: 'CLP' },
      { value: 500, currency: 'ISK' },
      { value: 150000, currency: 'IDR' },
    ]) {
      await payment.create({ ...ORDER, amount, paymentMethod: CARD });
    }
    const values = api
      .requests()
      .slice(before)
      .map((r) => (r.body as { amount: { value: number } }).amount.value);
    testMatch.same(values, [500000, 50000, 1500]);
    const e = await testTool.rejectionOf(
      payment.create({ ...ORDER, amount: { value: 150050, currency: 'IDR' }, paymentMethod: CARD }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'amount');
  });

  test('[payment-t49] results: a redirect, a refusal, an action for Drop-in', async () => {
    const payment = await connected();
    const cases: [Record<string, unknown>, Record<string, unknown>][] = [
      [
        {
          resultCode: 'RedirectShopper',
          action: { type: 'redirect', method: 'GET', url: 'https://test.adyen.com/hpp/3d' },
        },
        {
          status: 'requires-action',
          action: { kind: 'redirect', url: 'https://test.adyen.com/hpp/3d' },
        },
      ],
      [
        { resultCode: 'IdentifyShopper', action: { type: 'threeDS2', token: 'x' } },
        { status: 'requires-action', action: { kind: 'client' } },
      ],
      [
        { resultCode: 'Refused', refusalReasonCode: '2' },
        { status: 'failed', failure: '2' },
      ],
      [{ resultCode: 'Authorised' }, { status: 'succeeded' }],
      [{ resultCode: 'Received' }, { status: 'pending' }],
    ];
    for (const [answer, expected] of cases) {
      api.next.push({ status: 200, body: { pspReference: 'PSP9', ...answer } });
      const made = await payment.create({ ...ORDER, paymentMethod: CARD });
      assert.equal(made.id, 'PSP9');
      testMatch.like(made, expected);
    }
  });

  test('[payment-t50] refused before the call', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const raw = JSON.stringify({ type: 'scheme', number: '4111111111111111', cvc: '737' });
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: raw })],
      ['payment-method', payment.create({ ...ORDER, paymentMethod: 'pm_card_visa' })],
      ['payment-method', payment.create(ORDER)],
      [
        'return-url',
        payment.create({ amount: ORDER.amount, reference: 'R-1', paymentMethod: CARD }),
      ],
      [
        'metadata',
        payment.create({ ...ORDER, paymentMethod: CARD, metadata: { k: 'v'.repeat(81) } }),
      ],
      ['capture', payment.checkout({ ...ORDER, capture: 'manual' })],
      [
        'expires-at',
        payment.checkout({ ...ORDER, expiresAt: new Date(Date.now() + 25 * 3_600_000) }),
      ],
      ['amount', payment.capture({ paymentId: 'PSP1' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });
});

describe('saved methods', () => {
  test("[payment-t478] a method of Drop-in is stored under the merchant's own id of the customer, listed and deleted with it", async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveMethod({
      customerId: 'C-1',
      paymentMethod: CARD,
      idempotencyKey: 'store-1',
    });
    const [request] = api.requests().slice(before);
    assert.equal(
      `${String(request?.method)} ${String(request?.path)}`,
      'POST /v72/storedPaymentMethods',
    );
    assert.equal(request?.headers['idempotency-key'], 'store-1');
    testMatch.same(request.body, {
      merchantAccount: 'VeloECOM',
      shopperReference: 'C-1',
      paymentMethod: JSON.parse(CARD) as unknown,
      recurringProcessingModel: 'CardOnFile',
    });
    // Never more of the card than a receipt shows.
    testMatch.same(saved, {
      id: saved.id,
      customerId: 'C-1',
      kind: 'scheme',
      brand: 'visa',
      last4: '1111',
      expiryMonth: 3,
      expiryYear: 2030,
    });
    // Adyen's own example of the answer has no brand.
    api.next.push({ status: 201, body: storedOf('KHQC5N7G84BLNK43', 'C-1', { brand: undefined }) });
    const plain = await payment.saveMethod({ customerId: 'C-1', paymentMethod: CARD });
    assert.equal(plain.brand, undefined);
    const sent = api.requests().length;
    const cases: readonly (readonly [string, string | undefined, string])[] = [
      ['customer-id', undefined, CARD],
      ['customer-id', 'C1', CARD],
      ['customer-id', 'c'.repeat(257), CARD],
      ['payment-method', 'C-1', '4111111111111111'],
      ['payment-method', 'C-1', JSON.stringify({ type: 'scheme', number: '4111111111111111' })],
      ['payment-method', 'C-1', JSON.stringify({ type: 'scheme', storedPaymentMethodId: 'M5N7' })],
    ];
    for (const [field, customerId, paymentMethod] of cases) {
      const e = await testTool.rejectionOf(payment.saveMethod({ customerId, paymentMethod }));
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], field);
    }
    const orphan = await testTool.rejectionOf(payment.deleteMethod({ methodId: saved.id }));
    assert.ok(orphan instanceof PaymentInvalidError, String(orphan));
    assert.equal(orphan.params['field'], 'customer-id');
    assert.equal(api.requests().length, sent);
    api.next.push({ status: 201, body: {} });
    await assert.rejects(
      payment.saveMethod({ customerId: 'C-1', paymentMethod: CARD }),
      PaymentOutcomeUnknownError,
    );
    const listed = await payment.listMethods('C-1');
    assert.equal(
      api.requests().at(-1)?.url,
      '/v72/storedPaymentMethods?merchantAccount=VeloECOM&shopperReference=C-1',
    );
    assert.ok(listed.some((i) => i.id === saved.id));
    await payment.deleteMethod({ methodId: saved.id, customerId: 'C-1' });
    const last = api.requests().at(-1);
    assert.equal(
      `${String(last?.method)} ${String(last?.url)}`,
      `DELETE /v72/storedPaymentMethods/${saved.id}?merchantAccount=VeloECOM&shopperReference=C-1`,
    );
    assert.ok(!(await payment.listMethods('C-1')).some((i) => i.id === saved.id));
  });

  test('[payment-t479] a payment with a stored method names its shopper, ContAuth and the model; a wrong model stops the open', async () => {
    const payment = await connected({ storedMethodModel: 'UnscheduledCardOnFile' });
    await payment.create({
      ...ORDER,
      customer: { id: 'C-1', email: 'rider@velo.example' },
      paymentMethod: 'M5N7TQ4TG5PFWR50',
    });
    testMatch.like(api.requests().at(-1)?.body, {
      paymentMethod: { type: 'scheme', storedPaymentMethodId: 'M5N7TQ4TG5PFWR50' },
      shopperReference: 'C-1',
      shopperInteraction: 'ContAuth',
      recurringProcessingModel: 'UnscheduledCardOnFile',
    });
    // Drop-in's data of a stored card carries the security code the customer typed.
    const oneClick = {
      type: 'scheme',
      storedPaymentMethodId: 'M5N7TQ4TG5PFWR50',
      encryptedSecurityCode: 'test_737',
    };
    await payment.create({
      ...ORDER,
      customer: { id: 'C-1' },
      paymentMethod: JSON.stringify(oneClick),
    });
    testMatch.like(api.requests().at(-1)?.body, {
      paymentMethod: oneClick,
      shopperReference: 'C-1',
      shopperInteraction: 'ContAuth',
    });
    // Another payment names no shopper.
    await payment.create({ ...ORDER, customer: { id: 'C-1' }, paymentMethod: CARD });
    const other = api.requests().at(-1)?.body as Readonly<Record<string, unknown>>;
    assert.equal(other['shopperReference'], undefined);
    assert.equal(other['recurringProcessingModel'], undefined);
    const sent = api.requests().length;
    const e = await testTool.rejectionOf(
      payment.create({ ...ORDER, paymentMethod: 'M5N7TQ4TG5PFWR50' }),
    );
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
    assert.equal(api.requests().length, sent);
    const wrong = PaymentAdyen.named('wrong')
      .configure({ ...KEYS, storedMethodModel: 'Recurring' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.adyen.wrong-stored-method-model',
    );
  });
});

describe('notifications', () => {
  test("[payment-t51] the example of Adyen's docs verifies", async () => {
    // Adyen's documented example: its HMAC key, item and signature.
    const payment = await connected({ merchantAccount: 'TestMerchant', webhookUser: undefined });
    const body = JSON.stringify({
      live: 'false',
      notificationItems: [
        {
          NotificationRequestItem: {
            additionalData: { hmacSignature: 'coqCmt/IZ4E3CzPvMY8zTjQVL5hYJUiBRg8UU+iCWo0=' },
            amount: { value: 1130, currency: 'EUR' },
            pspReference: '7914073381342284',
            eventCode: 'AUTHORISATION',
            eventDate: '2019-05-06T17:15:34.121+02:00',
            merchantAccountCode: 'TestMerchant',
            operations: ['CANCEL', 'CAPTURE', 'REFUND'],
            merchantReference: 'TestPayment-1407325143704',
            paymentMethod: 'visa',
            success: 'true',
          },
        },
      ],
    });
    const [event] = await payment.verify({ headers: {}, body });
    testMatch.like(event, {
      type: 'AUTHORISATION',
      paymentId: '7914073381342284',
      status: 'authorized',
      amount: { value: 1130, currency: 'EUR' },
      reference: 'TestPayment-1407325143704',
    });
    assert.equal(EXAMPLE_HMAC_KEY.length, 64);
  });

  test('[payment-t52] modifications, a failure, every item checked', async () => {
    const payment = await connected();
    const events = await payment.verify(
      notificationOf([
        itemOf({ eventCode: 'CAPTURE', pspReference: 'MOD1', originalReference: 'PSP1' }),
        itemOf({
          eventCode: 'REFUND',
          pspReference: 'MOD2',
          originalReference: 'PSP1',
          amount: { value: 300, currency: 'EUR' },
        }),
        itemOf({ eventCode: 'AUTHORISATION', pspReference: 'PSP2', success: 'false' }),
      ]),
    );
    testMatch.like(events, [
      { type: 'CAPTURE', paymentId: 'PSP1', status: 'succeeded' },
      { type: 'REFUND', paymentId: 'PSP1', refundId: 'MOD2', amount: { value: 300 } },
      { type: 'AUTHORISATION', paymentId: 'PSP2', status: 'failed' },
    ]);
    const cases = [
      notificationOf([itemOf(), itemOf({ pspReference: 'PSP3' }, '00'.repeat(32))]),
      notificationOf([itemOf()], 'true'),
      notificationOf([]),
      { headers: { authorization: 'Basic eDp5' }, body: String(notificationOf().body) },
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    const none = PaymentAdyen.named('none')
      .configure({ apiKey: 'k', merchantAccount: 'm', baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf())),
      'leyyo.payment.adyen.missing-hmac-key',
    );
  });

  test('[payment-t386] the events of a dispute name it and where it stands, never the payment', async () => {
    const payment = await connected();
    const codes = [
      'REQUEST_FOR_INFORMATION',
      'NOTIFICATION_OF_CHARGEBACK',
      'CHARGEBACK',
      'INFORMATION_SUPPLIED',
      'CHARGEBACK_REVERSED',
      'SECOND_CHARGEBACK',
      'PREARBITRATION_WON',
      'PREARBITRATION_LOST',
      'DISPUTE_DEFENSE_PERIOD_ENDED',
    ];
    const events = await payment.verify(
      notificationOf(
        codes.map((eventCode) =>
          itemOf({ eventCode, pspReference: 'DSP1', originalReference: 'PSP8' }),
        ),
      ),
    );
    testMatch.same(
      events.map((e) => [e.type, e.disputeId, e.paymentId, e.disputeStatus, e.status, e.refundId]),
      [
        ['REQUEST_FOR_INFORMATION', 'DSP1', 'PSP8', 'inquiry', undefined, undefined],
        ['NOTIFICATION_OF_CHARGEBACK', 'DSP1', 'PSP8', 'needs-response', undefined, undefined],
        ['CHARGEBACK', 'DSP1', 'PSP8', 'needs-response', undefined, undefined],
        ['INFORMATION_SUPPLIED', 'DSP1', 'PSP8', 'under-review', undefined, undefined],
        ['CHARGEBACK_REVERSED', 'DSP1', 'PSP8', 'won', undefined, undefined],
        ['SECOND_CHARGEBACK', 'DSP1', 'PSP8', 'lost', undefined, undefined],
        ['PREARBITRATION_WON', 'DSP1', 'PSP8', 'won', undefined, undefined],
        ['PREARBITRATION_LOST', 'DSP1', 'PSP8', 'lost', undefined, undefined],
        ['DISPUTE_DEFENSE_PERIOD_ENDED', 'DSP1', 'PSP8', undefined, undefined, undefined],
      ],
    );
    assert.equal(events.length, codes.length);
    assert.equal(events[2]?.amount?.currency, 'EUR');
  });

  test('[payment-t385] the end of a reversal names the refund, and the payment as canceled when Adyen canceled it', async () => {
    const payment = await connected();
    const reversed = (action?: string, success = 'true'): Readonly<Record<string, unknown>> => {
      const item = itemOf({
        eventCode: 'CANCEL_OR_REFUND',
        pspReference: 'MOD9',
        originalReference: 'PSP8',
        success,
      });
      const extra = action === undefined ? {} : { 'modification.action': action };
      return { ...item, additionalData: { ...(item['additionalData'] as object), ...extra } };
    };
    const events = await payment.verify(
      notificationOf([
        reversed('cancel'),
        reversed('refund'),
        reversed(),
        reversed('cancel', 'false'),
        itemOf({ eventCode: 'CANCELLATION', pspReference: 'MOD10', originalReference: 'PSP7' }),
      ]),
    );
    testMatch.same(
      events.map((e) => [e.type, e.paymentId, e.refundId, e.status]),
      [
        ['CANCEL_OR_REFUND', 'PSP8', 'MOD9', 'canceled'],
        ['CANCEL_OR_REFUND', 'PSP8', 'MOD9', undefined],
        ['CANCEL_OR_REFUND', 'PSP8', 'MOD9', undefined],
        ['CANCEL_OR_REFUND', 'PSP8', 'MOD9', undefined],
        ['CANCELLATION', 'PSP7', undefined, 'canceled'],
      ],
    );
    assert.equal(events.length, 5);
  });
});

describe('errors', () => {
  test('[payment-t53] the error type of Adyen first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'security'), PaymentAuthenticationError],
      [errorOf(403, 'security', '901'), PaymentAuthenticationError],
      [errorOf(404), PaymentNotFoundError],
      [errorOf(409), PaymentConflictError],
      [errorOf(422, 'validation', '167'), PaymentRejectedError],
      [errorOf(429), PaymentQuotaError],
      // A checkout Adyen failed on its side may have been made.
      [errorOf(500, 'internal'), PaymentOutcomeUnknownError],
      [errorOf(501, 'internal'), PaymentProviderError],
      [errorOf(503, 'internal'), PaymentOutcomeUnknownError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.checkout(ORDER));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { resultCode: 'Authorised' } });
    await assert.rejects(
      payment.create({ ...ORDER, paymentMethod: CARD }),
      PaymentOutcomeUnknownError,
    );
  });

  test('[payment-t54] a server nothing listens on, the live address, no key', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.checkout(ORDER), PaymentUnavailableError);
    const live = PaymentAdyen.named('live')
      .configure({ apiKey: 'k', merchantAccount: 'm', livePrefix: '1797a841fbb37ca7-VeloECOM' })
      .attach();
    await live.connect();
    assert.equal(
      live.native.baseUrl,
      'https://1797a841fbb37ca7-VeloECOM-checkout-live.adyenpayments.com/checkout',
    );
    const empty = PaymentAdyen.named('empty')
      .configure({ apiKey: '', merchantAccount: 'm' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(empty.connect()),
      'leyyo.payment.adyen.missing-key',
    );
  });

  test("[payment-t55] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(422, 'validation', '174'));
    const e = await testTool.rejectionOf(payment.checkout(ORDER));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], '174');
  });
});

describe('package', () => {
  test('[payment-t56] the config and the test address', () => {
    assert.equal(PAYMENT_ADYEN_CONFIG, 'leyyo.payment.adyen.PaymentAdyenConfig');
    assert.equal(PAYMENT_ADYEN_TEST_URL, 'https://checkout-test.adyen.com');
    assert.equal(typeof PaymentAdyenConfig, 'function');
  });
});

describe('splits', () => {
  test('[payment-t501] split instructions on a payment, a session, a capture and a refund', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const eur = (value: number): { value: number; currency: string } => ({
      value,
      currency: 'EUR',
    });
    const [one, two] = ['BA00000000000000000000001', 'BA00000000000000000000002'];
    const order = {
      amount: eur(1050),
      reference: 'R-1001',
      returnUrl: 'https://velo.example/done',
      splits: [
        { seller: one, amount: eur(600), fee: eur(50), reference: 'R-1001-1' },
        { seller: two, amount: eur(380), fee: eur(20) },
      ],
    };
    await payment.create({ ...order, paymentMethod: CARD });
    await payment.checkout(order);
    const part = [{ seller: one, amount: eur(450), fee: eur(50) }];
    await payment.capture({
      paymentId: 'PSP1',
      amount: eur(500),
      splits: part,
      idempotencyKey: 'capture-1',
    });
    await payment.refund({
      paymentId: 'PSP1',
      amount: eur(500),
      splits: [{ seller: one, amount: eur(500) }],
      reference: 'REF-1',
    });
    const sent = api
      .requests()
      .slice(before)
      .map((r) => (r.body as { splits?: unknown }).splits);
    const whole = [
      { type: 'BalanceAccount', account: one, amount: eur(600), reference: 'R-1001-1' },
      { type: 'BalanceAccount', account: two, amount: eur(380), reference: 'R-1001' },
      // Adyen takes the fees of the platform as one commission.
      { type: 'Commission', amount: eur(70), reference: 'R-1001' },
    ];
    testMatch.same(sent, [
      whole,
      whole,
      [
        { type: 'BalanceAccount', account: one, amount: eur(450), reference: 'capture-1' },
        { type: 'Commission', amount: eur(50), reference: 'capture-1' },
      ],
      [{ type: 'BalanceAccount', account: one, amount: eur(500), reference: 'REF-1' }],
    ]);
    // Adyen would book the money of an unknown account to the platform without an error.
    const e = await testTool.rejectionOf(
      payment.checkout({ ...order, splits: [{ seller: 'velo', amount: eur(1050) }] }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'splits');
    assert.equal(api.requests().length, before + 4);
  });
});
