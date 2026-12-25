import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentDeclinedError,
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
  PAYMENT_PAYPAL_BASE_URL,
  PAYMENT_PAYPAL_CONFIG,
  PAYMENT_PAYPAL_SANDBOX_URL,
  PaymentPaypal,
  PaymentPaypalConfig,
  type PaymentPaypalOptions,
} from '@leyyo/payment-paypal';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CAPTURE_ID,
  CAPTURED,
  DISPUTE_ID,
  DISPUTED,
  disputeOf,
  errorOf,
  KEYS,
  notificationOf,
  ORDER_ID,
  orderOf,
  PAYMENTS,
  SELLER,
  SETUP_CARD,
  SETUP_WALLET,
  SPLIT_ORDER_ID,
  splitOrderOf,
  VAULT_CUSTOMER,
} from './paypal-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A PayPal connection to the fake, open. */
async function connected(extra: Partial<PaymentPaypalOptions> = {}): Promise<PaymentPaypal> {
  attachFetch();
  const payment = PaymentPaypal.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`, without the token's. */
function since(before: number): ReturnType<typeof api.requests> {
  return api
    .requests()
    .slice(before)
    .filter((r) => r.path !== '/v1/oauth2/token');
}

describe('requests', () => {
  test('[payment-t195] a checkout is an order: the token, PayPal-Request-Id, the approval page', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const checkout = await payment.checkout({
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      customer: { email: 'rider@velo.example' },
      locale: 'en-US',
      capture: 'manual',
      idempotencyKey: 'order-1001',
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 400 },
        { name: 'Helmet', quantity: 1, unitAmount: 250 },
      ],
    });
    const all = api.requests().slice(before);
    const token = all.find((r) => r.path === '/v1/oauth2/token');
    const basic = Buffer.from(`${KEYS.clientId}:${KEYS.clientSecret}`).toString('base64');
    assert.equal(token?.headers.authorization, `Basic ${basic}`);
    const [request] = since(before);
    assert.equal(request?.path, '/v2/checkout/orders');
    assert.equal(request.headers.authorization, 'Bearer A21-velo');
    assert.equal(request.headers['paypal-request-id'], 'order-1001');
    assert.equal(request.headers['prefer'], 'return=representation');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      intent: 'AUTHORIZE',
      purchase_units: [
        {
          custom_id: 'R-1001',
          description: 'Bike rental',
          amount: {
            currency_code: 'EUR',
            value: '10.50',
            breakdown: { item_total: { currency_code: 'EUR', value: '10.50' } },
          },
          items: [
            {
              name: 'City bike',
              quantity: '2',
              unit_amount: { currency_code: 'EUR', value: '4.00' },
              sku: 'bike',
            },
            { name: 'Helmet', quantity: '1', unit_amount: { currency_code: 'EUR', value: '2.50' } },
          ],
        },
      ],
      payment_source: {
        paypal: {
          email_address: 'rider@velo.example',
          experience_context: {
            return_url: 'https://velo.example/done',
            cancel_url: 'https://velo.example/cancel',
            locale: 'en-US',
            user_action: 'PAY_NOW',
          },
        },
      },
    });
    assert.ok(checkout.url.startsWith('https://www.sandbox.paypal.com/checkoutnow'));
    assert.equal(checkout.paymentId, checkout.id);
  });

  test('[payment-t196] HUF without decimals; currencies PayPal does not take are refused', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.checkout({
      amount: { value: 150000, currency: 'HUF' },
      reference: 'R-2',
      returnUrl: 'https://velo.example/r',
    });
    const [request] = since(before);
    const unit = (request?.body as { purchase_units: { amount: unknown }[] }).purchase_units[0];
    testMatch.same(unit?.amount, { currency_code: 'HUF', value: '1500' });
    for (const [amount, field] of [
      [{ value: 150050, currency: 'HUF' }, 'amount'],
      [{ value: 1050, currency: 'TRY' }, 'currency'],
    ] as const) {
      const e = await testTool.rejectionOf(
        payment.checkout({ amount, reference: 'R-3', returnUrl: 'https://velo.example/r' }),
      );
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], field);
    }
  });

  test('[payment-t197] capture: an approved AUTHORIZE order is authorized, then its authorization captured', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    // A partial capture reads the order's currency first, then the driver reads it again.
    api.next.push(orderOf(ORDER_ID, 'APPROVED'));
    api.next.push(orderOf(ORDER_ID, 'APPROVED'));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, { authorizations: PAYMENTS.authorizations }));
    const before = api.requests().length;
    const captured = await payment.capture({
      paymentId: ORDER_ID,
      amount: { value: 900, currency: 'EUR' },
      idempotencyKey: 'cap-1',
    });
    const [currencyRead, read, authorize, capture] = since(before);
    assert.equal(currencyRead?.method, 'GET');
    assert.equal(read?.method, 'GET');
    assert.equal(authorize?.path, `/v2/checkout/orders/${ORDER_ID}/authorize`);
    assert.equal(authorize.headers['paypal-request-id'], 'cap-1-authorize');
    assert.equal(capture?.path, '/v2/payments/authorizations/0AW2184448108334S/capture');
    testMatch.same(capture.body, {
      final_capture: true,
      amount: { currency_code: 'EUR', value: '9.00' },
    });
    assert.equal(captured.status, 'succeeded');
  });

  test('[payment-t198] capture of a CAPTURE order is in full; a part is refused', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    const before = api.requests().length;
    await payment.capture({ paymentId: ORDER_ID });
    const [, capture] = since(before);
    assert.equal(capture?.path, `/v2/checkout/orders/${ORDER_ID}/capture`);
    // The order's currency is read first, then the driver reads it again.
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    const e = await testTool.rejectionOf(
      payment.capture({ paymentId: ORDER_ID, amount: { value: 100, currency: 'EUR' } }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'amount');
    api.next.push(orderOf(ORDER_ID, 'PAYER_ACTION_REQUIRED', { intent: 'CAPTURE' }));
    await assert.rejects(payment.capture({ paymentId: ORDER_ID }), PaymentRejectedError);
  });

  test('[payment-t320] a capture again of a captured order answers its capture, not a refusal', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const captures = [
      { id: 'C-1', status: 'COMPLETED', amount: { currency_code: 'EUR', value: '10.50' } },
    ];
    // An order of intent CAPTURE captured by the first call, whose answer was lost.
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', { intent: 'CAPTURE' }, { captures }));
    let before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: ORDER_ID, idempotencyKey: 'cap-2' }), {
      status: 'succeeded',
      capturedAmount: { value: 1050 },
    });
    // Read only: nothing is captured twice.
    assert.deepEqual(
      since(before).map((r) => r.method),
      ['GET'],
    );
    // An order of intent AUTHORIZE whose authorization was captured.
    const authorized = {
      authorizations: [
        { id: 'A-1', status: 'CAPTURED', amount: { currency_code: 'EUR', value: '10.50' } },
      ],
      captures,
    };
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: ORDER_ID }), { status: 'succeeded' });
    // The same amount again (the order's currency is read first).
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    testMatch.like(
      await payment.capture({ paymentId: ORDER_ID, amount: { value: 1050, currency: 'EUR' } }),
      { status: 'succeeded', capturedAmount: { value: 1050 } },
    );
    assert.equal(since(before).filter((r) => r.method === 'POST').length, 0);
    // Another amount is another capture: refused, never answered as done.
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    api.next.push(orderOf(ORDER_ID, 'COMPLETED', {}, authorized));
    await assert.rejects(
      payment.capture({ paymentId: ORDER_ID, amount: { value: 900, currency: 'EUR' } }),
      PaymentRejectedError,
    );
    // A declined capture is no capture.
    api.next.push(
      orderOf(
        ORDER_ID,
        'COMPLETED',
        { intent: 'CAPTURE' },
        { captures: [{ id: 'C-2', status: 'DECLINED' }] },
      ),
    );
    await assert.rejects(payment.capture({ paymentId: ORDER_ID }), PaymentRejectedError);
  });

  test('[payment-t199] cancel voids the authorization; refund refunds the capture with its note', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.cancel({ paymentId: ORDER_ID });
    const refund = await payment.refund({
      paymentId: ORDER_ID,
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged bike',
      reference: 'RF-1',
      idempotencyKey: 'refund-7',
    });
    const paths = since(before).map((r) => `${r.method} ${r.path}`);
    testMatch.same(paths, [
      `GET /v2/checkout/orders/${ORDER_ID}`,
      'POST /v2/payments/authorizations/0AW2184448108334S/void',
      `GET /v2/checkout/orders/${ORDER_ID}`,
      // A partial refund reads the order's currency first.
      `GET /v2/checkout/orders/${ORDER_ID}`,
      `GET /v2/checkout/orders/${ORDER_ID}`,
      'POST /v2/payments/captures/2GG279541U471931P/refund',
    ]);
    testMatch.same(since(before).at(-1)?.body, {
      amount: { currency_code: 'EUR', value: '3.00' },
      note_to_payer: 'damaged bike',
      invoice_id: 'RF-1',
      custom_id: createHash('sha256').update('refund-7').digest('base64url').slice(0, 32),
    });
    testMatch.like(refund, { status: 'succeeded', paymentId: ORDER_ID, amount: { value: 300 } });
    api.next.push(orderOf(ORDER_ID, 'APPROVED', { intent: 'CAPTURE' }));
    await assert.rejects(payment.cancel({ paymentId: ORDER_ID }), PaymentRejectedError);
    const long = await testTool.rejectionOf(
      payment.refund({ paymentId: ORDER_ID, reason: 'x'.repeat(256) }),
    );
    assert.ok(long instanceof PaymentInvalidError);
  });

  test('[payment-t200] statuses of an order, its captures and refunds', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const refunds = (value: string): Record<string, unknown> => ({
      captures: [
        {
          id: 'C1',
          status: 'PARTIALLY_REFUNDED',
          amount: { currency_code: 'EUR', value: '10.50' },
        },
      ],
      refunds: [{ id: 'R1', status: 'COMPLETED', amount: { currency_code: 'EUR', value } }],
    });
    const cases: [ReturnType<typeof orderOf>, Record<string, unknown>][] = [
      [
        orderOf(ORDER_ID, 'PAYER_ACTION_REQUIRED'),
        { status: 'requires-action', action: { kind: 'redirect' } },
      ],
      [orderOf(ORDER_ID, 'APPROVED'), { status: 'authorized' }],
      [orderOf(ORDER_ID, 'VOIDED'), { status: 'canceled' }],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, { authorizations: [{ id: 'A', status: 'EXPIRED' }] }),
        { status: 'expired' },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, { captures: [{ id: 'C', status: 'DECLINED' }] }),
        { status: 'failed' },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, refunds('1.00')),
        { status: 'partially-refunded', refundedAmount: { value: 100 } },
      ],
      [
        orderOf(ORDER_ID, 'COMPLETED', {}, refunds('10.50')),
        { status: 'refunded', capturedAmount: { value: 1050 } },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get(ORDER_ID);
      assert.equal(read.reference, 'R-1001');
      testMatch.like(read, expected);
    }
  });
});

describe('notifications', () => {
  test('[payment-t201] PayPal confirms the event, sent back as it came', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const notification = notificationOf(CAPTURED);
    const [event] = await payment.verify(notification);
    testMatch.like(event, {
      id: CAPTURED.id,
      type: 'PAYMENT.CAPTURE.COMPLETED',
      paymentId: ORDER_ID,
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const [request] = since(before);
    assert.equal(request?.path, '/v1/notifications/verify-webhook-signature');
    assert.ok(request.text.endsWith(`"webhook_event":${String(notification.body)}}`));
    testMatch.like(request.body, { auth_algo: 'SHA256withRSA', webhook_id: KEYS.webhookId });
    const [order] = await payment.verify(
      notificationOf({
        id: 'WH-2',
        event_type: 'CHECKOUT.ORDER.APPROVED',
        resource: orderOf(ORDER_ID, 'APPROVED').body,
      }),
    );
    testMatch.like(order, { paymentId: ORDER_ID, status: 'authorized', reference: 'R-1001' });
  });

  test('[payment-t202] a missing header, a body that is no JSON, a FAILURE and no webhook id', async () => {
    const payment = await connected();
    const valid = notificationOf(CAPTURED);
    const headers = { ...valid.headers, 'PAYPAL-TRANSMISSION-SIG': undefined };
    await assert.rejects(payment.verify({ ...valid, headers }), PaymentSignatureError);
    await assert.rejects(payment.verify({ ...valid, body: 'not json' }), PaymentSignatureError);
    await assert.rejects(
      payment.verify({ ...valid, body: String(valid.body).replace('10.50', '99.50') }),
      PaymentSignatureError,
    );
    const none = PaymentPaypal.named('none')
      .configure({ clientId: KEYS.clientId, clientSecret: KEYS.clientSecret, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.paypal.missing-webhook-id',
    );
  });
});

describe('disputes', () => {
  test('[payment-t432] a dispute event names the dispute and where it stands, never the payment', async () => {
    const payment = await connected();
    const [event] = await payment.verify(notificationOf(DISPUTED));
    testMatch.same(event, {
      id: DISPUTED.id,
      type: 'CUSTOMER.DISPUTE.CREATED',
      occurredAt: new Date('2026-11-21T09:00:00Z'),
      disputeId: DISPUTE_ID,
      disputeStatus: 'needs-response',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const cases: readonly (readonly [string, Record<string, unknown>, string | undefined])[] = [
      ['CUSTOMER.DISPUTE.CREATED', { dispute_life_cycle_stage: 'INQUIRY' }, 'inquiry'],
      [
        'CUSTOMER.DISPUTE.CREATED',
        { dispute_life_cycle_stage: 'INQUIRY', status: 'OPEN' },
        'inquiry',
      ],
      ['CUSTOMER.DISPUTE.UPDATED', { status: 'OPEN' }, 'needs-response'],
      ['CUSTOMER.DISPUTE.UPDATED', { status: 'WAITING_FOR_BUYER_RESPONSE' }, 'under-review'],
      ['CUSTOMER.DISPUTE.UPDATED', { status: 'UNDER_REVIEW' }, 'under-review'],
      ['CUSTOMER.DISPUTE.UPDATED', { status: 'OTHER' }, 'under-review'],
      ['CUSTOMER.DISPUTE.UPDATED', { status: 'LATER' }, undefined],
      ['CUSTOMER.DISPUTE.RESOLVED', { status: 'RESOLVED' }, undefined],
      ...(
        [
          ['RESOLVED_BUYER_FAVOUR', 'lost'],
          ['ACCEPTED', 'lost'],
          ['RESOLVED_SELLER_FAVOUR', 'won'],
          ['RESOLVED_WITH_PAYOUT', 'won'],
          ['CANCELED_BY_BUYER', 'won'],
          ['DENIED', 'won'],
          ['NONE', 'won'],
        ] as const
      ).map(
        ([code, status]) =>
          [
            'CUSTOMER.DISPUTE.RESOLVED',
            // A resolved inquiry is resolved, not an inquiry.
            {
              status: 'RESOLVED',
              dispute_life_cycle_stage: 'INQUIRY',
              dispute_outcome: { outcome_code: code },
            },
            status,
          ] as const,
      ),
    ];
    for (const [type, extra, status] of cases) {
      const [mapped] = await payment.verify(
        notificationOf({ id: 'WH-D', event_type: type, resource: disputeOf(DISPUTE_ID, extra) }),
      );
      assert.equal(mapped?.disputeStatus, status, JSON.stringify(extra));
      assert.equal(mapped?.disputeId, DISPUTE_ID);
      assert.equal(mapped.status, undefined);
      assert.equal(mapped.paymentId, undefined);
    }
  });

  test('[payment-t433] getDispute reads the dispute, then the capture for its order', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    let before = api.requests().length;
    const dispute = await payment.getDispute(DISPUTE_ID);
    testMatch.same(
      since(before).map((r) => `${r.method} ${r.path}`),
      [`GET /v1/customer/disputes/${DISPUTE_ID}`, `GET /v2/payments/captures/${CAPTURE_ID}`],
    );
    testMatch.same(dispute, {
      id: DISPUTE_ID,
      paymentId: ORDER_ID,
      status: 'needs-response',
      providerStatus: 'WAITING_FOR_SELLER_RESPONSE',
      amount: { value: 1050, currency: 'EUR' },
      reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
      respondBy: new Date('2026-12-01T09:00:00.000Z'),
    });
    // A transaction PayPal has no capture of: the dispute without the payment.
    api.next.push({ status: 200, body: disputeOf(DISPUTE_ID, { status: 'UNDER_REVIEW' }) });
    api.next.push(errorOf(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID'));
    testMatch.same(await payment.getDispute(DISPUTE_ID), {
      id: DISPUTE_ID,
      status: 'under-review',
      providerStatus: 'UNDER_REVIEW',
      amount: { value: 1050, currency: 'EUR' },
      reason: 'MERCHANDISE_OR_SERVICE_NOT_RECEIVED',
    });
    // Any other failure of the capture's read is the call's failure.
    api.next.push({ status: 200, body: disputeOf(DISPUTE_ID) });
    api.next.push(errorOf(429, 'RATE_LIMIT_REACHED'));
    await assert.rejects(payment.getDispute(DISPUTE_ID), PaymentQuotaError);
    // No disputed transaction: one call; a resolved dispute without an outcome stays under review.
    api.next.push({
      status: 200,
      body: disputeOf(DISPUTE_ID, { status: 'RESOLVED', disputed_transactions: [] }),
    });
    before = api.requests().length;
    testMatch.like(await payment.getDispute(DISPUTE_ID), {
      status: 'under-review',
      providerStatus: 'RESOLVED',
    });
    assert.equal(since(before).length, 1);
    api.next.push({ status: 200, body: { links: [] } });
    await assert.rejects(payment.getDispute(DISPUTE_ID), PaymentProviderError);
    api.next.push(errorOf(404, 'RESOURCE_NOT_FOUND', 'INVALID_RESOURCE_ID'));
    await assert.rejects(payment.getDispute('PP-D-1'), PaymentNotFoundError);
  });

  test('[payment-t434] accept accepts the claim with a note and no key; contest is refused before the call', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const before = api.requests().length;
    const e = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: 'PP-D-4012',
        action: 'contest',
        evidence: 'The bike was handed over on the day.',
      }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'action');
    assert.equal(since(before).length, 0);
    const answered = await payment.answerDispute({
      disputeId: 'PP-D-4012',
      action: 'accept',
      idempotencyKey: 'dispute-4012',
    });
    const [accept, read, capture] = since(before);
    assert.equal(accept?.method, 'POST');
    assert.equal(accept.path, '/v1/customer/disputes/PP-D-4012/accept-claim');
    testMatch.same(accept.body, { note: 'The merchant accepts the claim.' });
    // The Disputes API lists no PayPal-Request-Id.
    assert.equal(accept.headers['paypal-request-id'], undefined);
    assert.equal(
      `${String(read?.method)} ${String(read?.path)}`,
      'GET /v1/customer/disputes/PP-D-4012',
    );
    assert.equal(capture?.path, `/v2/payments/captures/${CAPTURE_ID}`);
    testMatch.like(answered, {
      id: 'PP-D-4012',
      paymentId: ORDER_ID,
      status: 'lost',
      providerStatus: 'RESOLVED',
    });
    assert.equal(answered.respondBy, undefined);
    assert.equal(payment.idempotentOperations.includes('answer-dispute'), false);
    // A dispute that takes no answer any more.
    api.next.push(errorOf(422, 'UNPROCESSABLE_ENTITY', 'INVALID_DISPUTE_STATE'));
    await assert.rejects(
      payment.answerDispute({ disputeId: 'PP-D-4012', action: 'accept' }),
      PaymentRejectedError,
    );
  });
});

describe('saved methods', () => {
  test('[payment-t435] saveMethod vaults an approved setup token; only what a receipt shows comes back', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const before = api.requests().length;
    const card = await payment.saveMethod({
      paymentMethod: SETUP_CARD,
      customerId: 'customer-42',
      idempotencyKey: 'vault-1',
    });
    const wallet = await payment.saveMethod({ paymentMethod: SETUP_WALLET });
    const [first, second] = since(before);
    assert.equal(
      `${String(first?.method)} ${String(first?.path)}`,
      'POST /v3/vault/payment-tokens',
    );
    assert.equal(first?.headers['paypal-request-id'], 'vault-1');
    testMatch.same(first.body, {
      payment_source: { token: { id: SETUP_CARD, type: 'SETUP_TOKEN' } },
      customer: { id: 'customer-42' },
    });
    testMatch.same(second?.body, {
      payment_source: { token: { id: SETUP_WALLET, type: 'SETUP_TOKEN' } },
    });
    testMatch.same(card, {
      id: card.id,
      customerId: 'customer-42',
      kind: 'card',
      brand: 'VISA',
      last4: '1111',
      expiryMonth: 4,
      expiryYear: 2029,
    });
    // The customer of the setup token, as PayPal answers it.
    testMatch.same(wallet, { id: wallet.id, customerId: VAULT_CUSTOMER, kind: 'paypal' });
    // A card PayPal answers more of, or oddly: nothing that is no last digits or no month.
    api.next.push({
      status: 201,
      body: {
        id: 'token-odd-1',
        payment_source: { card: { last_digits: '4111111111111111', expiry: '2029-13' } },
      },
    });
    testMatch.same(await payment.saveMethod({ paymentMethod: SETUP_CARD }), {
      id: 'token-odd-1',
      kind: 'card',
    });
    api.next.push({ status: 201, body: { payment_source: {} } });
    await assert.rejects(
      payment.saveMethod({ paymentMethod: SETUP_CARD }),
      PaymentOutcomeUnknownError,
    );
    const calls = api.requests().length;
    for (const sending of [
      payment.saveMethod({ paymentMethod: SETUP_CARD, customerId: 'c-1' }),
      payment.listMethods('c-1'),
      payment.listMethods('x'.repeat(37)),
    ]) {
      const e = await testTool.rejectionOf(sending);
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], 'customer-id');
    }
    assert.equal(api.requests().length, calls);
  });

  test('[payment-t436] listMethods reads every page of five; deleteMethod deletes the token', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const owner = 'customer-pages';
    const saved: string[] = [];
    for (let index = 0; index < 6; index++) {
      saved.push((await payment.saveMethod({ paymentMethod: SETUP_CARD, customerId: owner })).id);
    }
    let before = api.requests().length;
    const listed = await payment.listMethods(owner);
    const pages = since(before);
    testMatch.same(
      pages.map((r) => `${r.method} ${r.path}?${r.query.toString()}`),
      [1, 2].map(
        (page) =>
          `GET /v3/vault/payment-tokens?customer_id=${owner}&page_size=5&page=${String(page)}&total_required=true`,
      ),
    );
    testMatch.same(
      listed.map((i) => i.id),
      saved,
    );
    testMatch.same(listed[0], {
      id: saved[0],
      customerId: owner,
      kind: 'card',
      brand: 'VISA',
      last4: '1111',
      expiryMonth: 4,
      expiryYear: 2029,
    });
    // Ten pages at most, whatever PayPal says.
    api.next.push({ status: 200, body: { total_pages: 99, payment_tokens: [] } });
    before = api.requests().length;
    await payment.listMethods(owner);
    assert.equal(since(before).length, 10);
    before = api.requests().length;
    await payment.deleteMethod({ methodId: saved[0] ?? '', customerId: owner });
    const [deleted] = since(before);
    assert.equal(
      `${String(deleted?.method)} ${String(deleted?.path)}`,
      `DELETE /v3/vault/payment-tokens/${String(saved[0])}`,
    );
    assert.equal((await payment.listMethods(owner)).length, 5);
    await assert.rejects(payment.deleteMethod({ methodId: saved[0] ?? '' }), PaymentNotFoundError);
    assert.equal((await payment.listMethods('customer-none')).length, 0);
  });

  test('[payment-t437] create pays an order with a saved method: its kind given, or read from the token', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const wallet = await payment.saveMethod({ paymentMethod: SETUP_WALLET });
    const order = {
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      customer: { id: 'C-1', email: 'rider@velo.example' },
      locale: 'en-US',
    };
    let before = api.requests().length;
    const paid = await payment.create({
      ...order,
      paymentMethod: 'vault-card-1',
      paymentMethodType: 'card',
      idempotencyKey: 'order-1001',
      items: [{ id: 'bike', name: 'City bike', quantity: 1, unitAmount: 1050 }],
    });
    // The kind was given: one call.
    const [request, ...rest] = since(before);
    assert.equal(rest.length, 0);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /v2/checkout/orders');
    assert.equal(request?.headers['paypal-request-id'], 'order-1001');
    testMatch.same(request.body, {
      intent: 'CAPTURE',
      purchase_units: [
        {
          custom_id: 'R-1001',
          description: 'Bike rental',
          amount: {
            currency_code: 'EUR',
            value: '10.50',
            breakdown: { item_total: { currency_code: 'EUR', value: '10.50' } },
          },
          items: [
            {
              name: 'City bike',
              quantity: '1',
              unit_amount: { currency_code: 'EUR', value: '10.50' },
              sku: 'bike',
            },
          ],
        },
      ],
      payment_source: {
        card: {
          vault_id: 'vault-card-1',
          // A card's context has no locale.
          experience_context: {
            return_url: 'https://velo.example/done',
            cancel_url: 'https://velo.example/cancel',
          },
        },
      },
    });
    testMatch.like(paid, {
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      capturedAmount: { value: 1050 },
      reference: 'R-1001',
    });
    // Without the kind the token is read first; a manual capture is an order of intent AUTHORIZE.
    before = api.requests().length;
    const held = await payment.create({ ...order, paymentMethod: wallet.id, capture: 'manual' });
    const [token, authorized] = since(before);
    assert.equal(
      `${String(token?.method)} ${String(token?.path)}`,
      `GET /v3/vault/payment-tokens/${wallet.id}`,
    );
    testMatch.like(authorized?.body, {
      intent: 'AUTHORIZE',
      purchase_units: [{ custom_id: 'R-1001', amount: { currency_code: 'EUR', value: '10.50' } }],
      payment_source: {
        paypal: {
          vault_id: wallet.id,
          experience_context: {
            return_url: 'https://velo.example/done',
            cancel_url: 'https://velo.example/cancel',
            locale: 'en-US',
          },
        },
      },
    });
    assert.equal(held.status, 'authorized');
    // Venmo takes none of the context; no pages, no context at all.
    before = api.requests().length;
    await payment.create({ ...order, paymentMethod: 'vault-venmo-1', paymentMethodType: 'venmo' });
    await payment.create({
      amount: order.amount,
      reference: 'R-1002',
      paymentMethod: 'vault-apple-1',
      paymentMethodType: 'apple_pay',
    });
    const [venmo, apple] = since(before);
    testMatch.same((venmo?.body as { payment_source: unknown }).payment_source, {
      venmo: { vault_id: 'vault-venmo-1' },
    });
    testMatch.same((apple?.body as { payment_source: unknown }).payment_source, {
      apple_pay: { vault_id: 'vault-apple-1' },
    });
    // The bank wants the customer: the order waits with PayPal's page.
    api.next.push(orderOf('ORDER-3DS', 'PAYER_ACTION_REQUIRED', { intent: 'CAPTURE' }));
    testMatch.like(
      await payment.create({ ...order, paymentMethod: 'vault-card-1', paymentMethodType: 'card' }),
      { status: 'requires-action', action: { kind: 'redirect' } },
    );
  });

  test('[payment-t438] create is refused before the call without a saved method, with metadata, an unknown kind or a customer id', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const order = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };
    const before = api.requests().length;
    const cases = [
      ['payment-method', order],
      ['metadata', { ...order, paymentMethod: 'vault-card-1', metadata: { channel: 'web' } }],
      [
        'payment-method-type',
        { ...order, paymentMethod: 'vault-card-1', paymentMethodType: 'ideal' },
      ],
      [
        'payment-method-type',
        { ...order, paymentMethod: 'vault-card-1', paymentMethodType: 'constructor' },
      ],
      ['customer-id', { ...order, paymentMethod: 'vault-card-1', customerId: 'customer-42' }],
      [
        'currency',
        {
          amount: { value: 1050, currency: 'TRY' },
          reference: 'R-1',
          paymentMethod: 'vault-card-1',
        },
      ],
    ] as const;
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.create(request));
      assert.ok(e instanceof PaymentInvalidError, field);
      assert.equal(e.params['field'], field);
    }
    assert.equal(since(before).length, 0);
    // A token the vault does not know, or of a kind an order takes no vault id for.
    await assert.rejects(
      payment.create({ ...order, paymentMethod: 'vault-gone-1' }),
      PaymentNotFoundError,
    );
    api.next.push({ status: 200, body: { id: 'vault-bank-1', payment_source: { bank: {} } } });
    await assert.rejects(
      payment.create({ ...order, paymentMethod: 'vault-bank-1' }),
      PaymentProviderError,
    );
    assert.equal(
      since(before).some((r) => r.method === 'POST'),
      false,
    );
  });
});

describe('errors', () => {
  test('[payment-t203] the issues and names of PayPal first, then the status', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'AUTHENTICATION_FAILURE'), PaymentAuthenticationError],
      [errorOf(403, 'NOT_AUTHORIZED', 'PERMISSION_DENIED'), PaymentAuthenticationError],
      [errorOf(422, 'UNPROCESSABLE_ENTITY', 'INSTRUMENT_DECLINED'), PaymentDeclinedError],
      [errorOf(422, 'UNPROCESSABLE_ENTITY', 'ORDER_ALREADY_CAPTURED'), PaymentRejectedError],
      [errorOf(404, 'RESOURCE_NOT_FOUND'), PaymentNotFoundError],
      [errorOf(429, 'RATE_LIMIT_REACHED'), PaymentQuotaError],
      [errorOf(500, 'INTERNAL_SERVER_ERROR'), PaymentProviderError],
      [errorOf(503, 'SERVICE_UNAVAILABLE'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get(ORDER_ID));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: ORDER_ID } });
    await assert.rejects(payment.get(ORDER_ID), PaymentProviderError);
  });

  test('[payment-t204] a refused token, a server nothing listens on, missing credentials', async () => {
    const payment = await connected();
    api.next.push({ status: 401, body: { error: 'invalid_client', error_description: 'fake' } });
    await assert.rejects(payment.get(ORDER_ID), PaymentAuthenticationError);
    const away = PaymentPaypal.named('away')
      .configure({ ...KEYS, baseUrl: 'http://127.0.0.1:9' })
      .attach();
    await away.connect();
    await assert.rejects(away.get(ORDER_ID), PaymentUnavailableError);
    const none = PaymentPaypal.named('none')
      .configure({ clientId: 'x', clientSecret: '' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(none.connect()),
      'leyyo.payment.paypal.missing-credentials',
    );
  });

  test("[payment-t205] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    api.next.push(errorOf(422, 'UNPROCESSABLE_ENTITY', 'INSTRUMENT_DECLINED'));
    const e = await testTool.rejectionOf(payment.get(ORDER_ID));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'INSTRUMENT_DECLINED');
  });
});

describe('package', () => {
  test('[payment-t206] the config and the addresses', () => {
    assert.equal(PAYMENT_PAYPAL_CONFIG, 'leyyo.payment.paypal.PaymentPaypalConfig');
    assert.equal(PAYMENT_PAYPAL_BASE_URL, 'https://api-m.paypal.com');
    assert.equal(PAYMENT_PAYPAL_SANDBOX_URL, 'https://api-m.sandbox.paypal.com');
    assert.equal(typeof PaymentPaypalConfig, 'function');
  });
});

describe('splits', () => {
  const eur = (value: number): { value: number; currency: string } => ({ value, currency: 'EUR' });
  const ORDER = {
    amount: eur(1050),
    reference: 'R-1001',
    returnUrl: 'https://velo.example/done',
  };

  /** The claims of the unsigned token in `PayPal-Auth-Assertion`; `undefined` without the header. */
  const claimsOf = (
    request: { headers: Readonly<Record<string, unknown>> } | undefined,
  ): unknown => {
    const header = request?.headers['paypal-auth-assertion'];
    if (typeof header !== 'string') {
      return undefined;
    }
    const [head, claims, signature] = header.split('.');
    assert.equal(Buffer.from(head ?? '', 'base64url').toString(), '{"alg":"none"}');
    assert.equal(signature, '');
    return JSON.parse(Buffer.from(claims ?? '', 'base64url').toString());
  };
  const CLAIMS = { iss: KEYS.clientId, payer_id: SELLER };

  test('[payment-t502] an order of one seller, and a captured part with its own fee', async () => {
    const payment = await connected({ partnerAttributionId: 'Velo_BN' });
    await payment.checkout({
      ...ORDER,
      splits: [{ seller: SELLER, amount: eur(1000), fee: eur(50) }],
    });
    const order = api.requests().at(-1);
    assert.equal(order?.headers['paypal-partner-attribution-id'], 'Velo_BN');
    testMatch.like(order.body, {
      purchase_units: [
        {
          amount: { currency_code: 'EUR', value: '10.50' },
          payee: { merchant_id: SELLER },
          payment_instruction: {
            disbursement_mode: 'INSTANT',
            platform_fees: [{ amount: { currency_code: 'EUR', value: '0.50' } }],
          },
        },
      ],
    });
    const before = api.requests().length;
    for (const splits of [
      [{ seller: 'seller@velo.example', amount: eur(1050) }],
      [
        { seller: SELLER, amount: eur(1000) },
        { seller: 'VYYFH3WJ4JPJR', amount: eur(50) },
      ],
    ]) {
      const e = await testTool.rejectionOf(payment.checkout({ ...ORDER, splits }));
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], 'splits');
    }
    assert.equal(api.requests().length, before);

    const authorized = splitOrderOf('COMPLETED', { authorizations: PAYMENTS.authorizations });
    api.next.push(authorized, authorized);
    const part = {
      paymentId: SPLIT_ORDER_ID,
      amount: eur(500),
      splits: [{ seller: SELLER, amount: eur(480), fee: eur(20) }],
    };
    await payment.capture(part);
    const capture = api.requests().findLast((r) => r.method === 'POST');
    assert.ok(capture !== undefined);
    assert.ok(capture.path.startsWith('/v2/payments/authorizations/'));
    testMatch.same(claimsOf(capture), CLAIMS);
    testMatch.like(capture.body, {
      amount: { value: '5.00' },
      payment_instruction: { platform_fees: [{ amount: { value: '0.20' } }] },
    });
    // An order of intent CAPTURE is captured as it was made.
    const approved = splitOrderOf('APPROVED', {}, 'CAPTURE');
    api.next.push(approved, approved);
    const whole = { ...part, amount: eur(1050), splits: [{ seller: SELLER, amount: eur(1050) }] };
    const e = await testTool.rejectionOf(payment.capture(whole));
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'splits');
  });

  test('[payment-t503] a refund acts for the seller and names what the platform gives back', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const paid = splitOrderOf('COMPLETED', PAYMENTS);
    const refund = (seller = SELLER): Promise<unknown> =>
      payment.refund({
        paymentId: SPLIT_ORDER_ID,
        amount: eur(500),
        splits: [{ seller, amount: eur(480), fee: eur(20) }],
      });
    api.next.push(paid, paid);
    await refund();
    const sent = api.requests().at(-1);
    testMatch.same(claimsOf(sent), CLAIMS);
    testMatch.same((sent?.body as Record<string, unknown>)['payment_instruction'], {
      platform_fees: [{ amount: { currency_code: 'EUR', value: '0.20' } }],
    });
    // Without splits the seller still gives it back; an order of the application asserts nobody.
    api.next.push(paid);
    await payment.refund({ paymentId: SPLIT_ORDER_ID });
    testMatch.same(claimsOf(api.requests().at(-1)), CLAIMS);
    await payment.refund({ paymentId: ORDER_ID });
    assert.equal(claimsOf(api.requests().at(-1)), undefined);
    const held = splitOrderOf('COMPLETED', { authorizations: PAYMENTS.authorizations });
    api.next.push(held);
    await payment.cancel({ paymentId: SPLIT_ORDER_ID });
    testMatch.same(claimsOf(api.requests().findLast((r) => r.path.endsWith('/void'))), CLAIMS);
    const before = api.requests().length;
    api.next.push(paid, paid);
    const e = await testTool.rejectionOf(refund('VYYFH3WJ4JPJR'));
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'splits');
    assert.ok(
      api
        .requests()
        .slice(before)
        .every((r) => r.method === 'GET'),
    );
  });
});

describe('a change made, its read after it failed', () => {
  test('[payment-t559] a captured or voided authorization whose order cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    // The token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const open = orderOf(
      ORDER_ID,
      'COMPLETED',
      {},
      { authorizations: [{ id: 'A1', status: 'CREATED' }] },
    );
    for (const change of [
      () => payment.capture({ paymentId: ORDER_ID }),
      () => payment.cancel({ paymentId: ORDER_ID }),
    ]) {
      api.next.push(open, { status: 201, body: { id: 'C1' } }, errorOf(429, 'RATE_LIMIT_REACHED'));
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
    }
  });
});

describe('a cancel asked again', () => {
  test('[payment-t554] an authorization that is voided already answers the canceled payment', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const before = api.requests().length;
    api.next.push(
      orderOf(ORDER_ID, 'COMPLETED', {}, { authorizations: [{ id: 'A1', status: 'VOIDED' }] }),
    );
    testMatch.like(await payment.cancel({ paymentId: ORDER_ID }), { status: 'canceled' });
    assert.equal(since(before).filter((r) => r.method === 'POST').length, 0);
    // One that was captured is no cancel.
    api.next.push(
      orderOf(ORDER_ID, 'COMPLETED', {}, { ...PAYMENTS, authorizations: [{ status: 'VOIDED' }] }),
    );
    await assert.rejects(payment.cancel({ paymentId: ORDER_ID }), PaymentRejectedError);
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t579] a create, a capture, a cancel or a refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    // The access token first, so it is no request of the changes.
    await payment.get(ORDER_ID);
    for (const change of [
      () =>
        payment.create({
          amount: { value: 1050, currency: 'EUR' },
          reference: 'R-1',
          paymentMethod: 'vault-card-1',
        }),
      () => payment.capture({ paymentId: ORDER_ID }),
      () => payment.cancel({ paymentId: ORDER_ID }),
      () => payment.refund({ paymentId: ORDER_ID }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a dispute answered, its read after it failed', () => {
  test('[payment-t589] an answer the provider took whose dispute cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    for (const status of [404, 429]) {
      const before = api.requests().length;
      api.next.push({ status: 200, body: {} }, { status, body: {} });
      const e = await testTool.rejectionOf(
        payment.answerDispute({ disputeId: 'PP-D-1', action: 'accept' }),
      );
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
      assert.equal(api.requests().length - before, 2);
    }
  });
});

describe('a full refund asked again after its answer was lost', () => {
  const refunded = orderOf(
    ORDER_ID,
    'COMPLETED',
    { intent: 'CAPTURE' },
    {
      captures: [
        { id: 'C-7', status: 'REFUNDED', amount: { currency_code: 'EUR', value: '10.50' } },
      ],
    },
  );

  test('[payment-t601] with its own key it is sent again, so PayPal answers the refund of the key; refused, the outcome is unknown', async () => {
    const payment = await connected();
    // The access token first, so the answers below meet the calls.
    await payment.get(ORDER_ID);
    const before = api.requests().length;
    const amount = { currency_code: 'EUR', value: '10.50' };
    api.next.push(refunded, { status: 200, body: { id: 'RF-7', status: 'COMPLETED', amount } });
    testMatch.like(await payment.refund({ paymentId: ORDER_ID, idempotencyKey: 'refund-7' }), {
      id: 'RF-7',
      status: 'succeeded',
      amount: { value: 1050 },
    });
    const sent = api.requests().slice(before).at(-1);
    assert.equal(sent?.path, '/v2/payments/captures/C-7/refund');
    assert.equal(sent.headers['paypal-request-id'], 'refund-7');
    // PayPal no longer knows the key.
    api.next.push(refunded, errorOf(422, 'UNPROCESSABLE_ENTITY', 'CAPTURE_FULLY_REFUNDED'));
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: ORDER_ID, idempotencyKey: 'refund-7' }),
    );
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'nothing-left', idempotencyKey: 'refund-7' });
    // Without a key of its own it cannot be the call before: refused, nothing sent.
    const last = api.requests().length;
    api.next.push(refunded);
    await assert.rejects(payment.refund({ paymentId: ORDER_ID }), PaymentRejectedError);
    assert.equal(api.requests().length - last, 1);
  });

  test('[payment-t603] with two captures, a repeat goes to the refunded one, never to the next open one', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const eur = (value: string): object => ({ currency_code: 'EUR', value });
    const two = (first: string, second: string): ReturnType<typeof orderOf> =>
      orderOf(
        ORDER_ID,
        'COMPLETED',
        { intent: 'AUTHORIZE' },
        {
          captures: [
            { id: 'C-1', status: first, amount: eur('4.00') },
            { id: 'C-2', status: second, amount: eur('6.50') },
          ],
        },
      );
    const own = { paymentId: ORDER_ID, idempotencyKey: 'refund-7' };
    const posts = (from: number): string[] =>
      api
        .requests()
        .slice(from)
        .filter((r) => r.method === 'POST')
        .map((r) => `${r.path} ${String(r.headers['paypal-request-id'])}`);
    const before = api.requests().length;
    api.next.push(two('COMPLETED', 'COMPLETED'), { status: 502, body: {} });
    await assert.rejects(payment.refund(own), PaymentOutcomeUnknownError);
    api.next.push(two('REFUNDED', 'COMPLETED'), {
      status: 200,
      body: { id: 'RF-1', status: 'COMPLETED', amount: eur('4.00') },
    });
    testMatch.like(await payment.refund(own), { id: 'RF-1', amount: { value: 400 } });
    const first = '/v2/payments/captures/C-1/refund refund-7';
    assert.deepEqual(posts(before), [first, first]);
    // The key is not known there: whether it was the other call's cannot be told, nothing else is sent.
    const refused = errorOf(422, 'UNPROCESSABLE_ENTITY', 'CAPTURE_FULLY_REFUNDED');
    const last = api.requests().length;
    api.next.push(two('REFUNDED', 'COMPLETED'), refused);
    const e = await testTool.rejectionOf(payment.refund(own));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
    assert.deepEqual(posts(last), [first]);
    // A part refund of the second is asked again there, not of the first, which was pending then.
    const part = api.requests().length;
    api.next.push(two('COMPLETED', 'PARTIALLY_REFUNDED'), {
      status: 200,
      body: { id: 'RF-2', status: 'COMPLETED', amount: eur('6.50') },
    });
    await payment.refund(own);
    assert.deepEqual(posts(part), ['/v2/payments/captures/C-2/refund refund-7']);
    // Without a key of its own it is a new refund: the first that has money left.
    const free = api.requests().length;
    api.next.push(two('REFUNDED', 'COMPLETED'), {
      status: 200,
      body: { id: 'RF-3', status: 'COMPLETED', amount: eur('6.50') },
    });
    await payment.refund({ paymentId: ORDER_ID });
    assert.equal(posts(free)[0]?.split(' ')[0], '/v2/payments/captures/C-2/refund');
  });

  test('[payment-t604] with two authorizations, a capture asked again never takes the money of the next one', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const eur = { currency_code: 'EUR', value: '5.00' };
    const order = orderOf(
      ORDER_ID,
      'COMPLETED',
      { intent: 'AUTHORIZE' },
      {
        authorizations: [
          { id: 'A-1', status: 'CAPTURED', amount: eur },
          { id: 'A-2', status: 'CREATED', amount: eur },
        ],
        captures: [{ id: 'C-1', status: 'COMPLETED', amount: eur }],
      },
    );
    const own = { paymentId: ORDER_ID, idempotencyKey: 'capture-7' };
    const posts = (from: number): string[] =>
      api
        .requests()
        .slice(from)
        .filter((r) => r.method === 'POST')
        .map((r) => r.path);
    const before = api.requests().length;
    api.next.push(order, { status: 200, body: { id: 'C-1', status: 'COMPLETED' } }, order);
    testMatch.like(await payment.capture(own), { capturedAmount: { value: 500 } });
    assert.deepEqual(posts(before), ['/v2/payments/authorizations/A-1/capture']);
    const last = api.requests().length;
    api.next.push(order, errorOf(422, 'UNPROCESSABLE_ENTITY', 'AUTHORIZATION_ALREADY_CAPTURED'));
    const e = await testTool.rejectionOf(payment.capture(own));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
    assert.deepEqual(posts(last), ['/v2/payments/authorizations/A-1/capture']);
  });
});

describe('a change to one of the captures of an order', () => {
  const eur = (value: string): object => ({ currency_code: 'EUR', value });
  const orderWith = (parts: Readonly<Record<string, unknown>>): ReturnType<typeof orderOf> =>
    orderOf(ORDER_ID, 'COMPLETED', { intent: 'AUTHORIZE' }, parts);
  const part = (id: string, status: string): object => ({ id, status, amount: eur('5.00') });
  const posts = (from: number): string[] =>
    api
      .requests()
      .slice(from)
      .filter((r) => r.method === 'POST')
      .map((r) => r.path);

  test('[payment-t613] the refund of the key in the order is answered, also after PayPal forgot the key', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const refundKey = createHash('sha256').update('refund-7').digest('base64url').slice(0, 32);
    const own = {
      paymentId: ORDER_ID,
      idempotencyKey: 'refund-7',
      amount: { value: 200, currency: 'EUR' },
    };
    const captures = [part('C-1', 'PARTIALLY_REFUNDED')];
    const refund = { id: 'RF-1', status: 'COMPLETED', amount: eur('2.00') };
    const before = api.requests().length;
    const known = orderWith({ captures, refunds: [{ ...refund, custom_id: refundKey }] });
    api.next.push(known, known);
    testMatch.like(await payment.refund(own), { id: 'RF-1', amount: { value: 200 } });
    assert.deepEqual(posts(before), []);
    const other = orderWith({ captures, refunds: [refund] });
    api.next.push(other, other, { status: 201, body: { ...refund, id: 'RF-2' } });
    testMatch.like(await payment.refund(own), { id: 'RF-2' });
    testMatch.like(api.requests().at(-1)?.body, { custom_id: refundKey });
    // PayPal knows the key with the body of an older version.
    api.next.push(
      other,
      other,
      errorOf(422, 'UNPROCESSABLE_ENTITY', 'PAYPAL_REQUEST_ID_PREVIOUSLY_USED'),
    );
    const e = await testTool.rejectionOf(payment.refund(own));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
  });

  test('[payment-t614] a call without a key and its repeat with the key of the error go to the same part: one begun before one that is open', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const cases = [
      [
        (r: object) => payment.refund({ paymentId: ORDER_ID, ...r }),
        { captures: [part('C-1', 'COMPLETED'), part('C-2', 'PARTIALLY_REFUNDED')] },
        '/v2/payments/captures/C-2/refund',
      ],
      [
        (r: object) => payment.capture({ paymentId: ORDER_ID, ...r }),
        { authorizations: [part('A-1', 'CREATED'), part('A-2', 'PARTIALLY_CAPTURED')] },
        '/v2/payments/authorizations/A-2/capture',
      ],
    ] as const;
    for (const [run, parts, path] of cases) {
      const before = api.requests().length;
      api.next.push(orderWith(parts), { status: 502, body: {} });
      const e = await testTool.rejectionOf(run({}));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      api.next.push(orderWith(parts), { status: 502, body: {} });
      await testTool.rejectionOf(run({ idempotencyKey: e.params['idempotencyKey'] }));
      assert.deepEqual(posts(before), [path, path]);
    }
  });

  test('[payment-t632] the key of a refund of another amount sends nothing; the event of a refund never tells the mark as its reference', async () => {
    const payment = await connected();
    await payment.get(ORDER_ID);
    const custom_id = createHash('sha256').update('refund-7').digest('base64url').slice(0, 32);
    const refund = { id: 'RF-1', status: 'COMPLETED', amount: eur('2.00'), custom_id };
    const known = orderWith({ captures: [part('C-1', 'PARTIALLY_REFUNDED')], refunds: [refund] });
    const before = api.requests().length;
    api.next.push(known, known);
    const e = await testTool.rejectionOf(
      payment.refund({
        paymentId: ORDER_ID,
        idempotencyKey: 'refund-7',
        amount: { value: 300, currency: 'EUR' },
      }),
    );
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
    assert.deepEqual(posts(before), []);
    for (const invoice_id of ['RF-1001', undefined]) {
      const [event] = await payment.verify(
        notificationOf({
          id: 'WH-9',
          event_type: 'PAYMENT.CAPTURE.REFUNDED',
          resource: { ...refund, ...(invoice_id === undefined ? {} : { invoice_id }) },
        }),
      );
      assert.equal(event?.refundId, 'RF-1');
      assert.equal(event.reference, invoice_id);
    }
  });
});
