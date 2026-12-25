import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { provider, BaseError } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentDeclinedError,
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
  PaymentTimeoutError,
} from '@leyyo/payment';
import {
  PAYMENT_SQUARE_API_VERSION,
  PAYMENT_SQUARE_BASE_URL,
  PAYMENT_SQUARE_CONFIG,
  PAYMENT_SQUARE_SANDBOX_URL,
  PaymentSquare,
  PaymentSquareConfig,
  type PaymentSquareOptions,
} from '@leyyo/payment-square';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  DISPUTED,
  disputeOf,
  errorOf,
  KEYS,
  notificationOf,
  paymentOf,
  UPDATED,
} from './square-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Square connection to the fake, open. */
async function connected(extra: Partial<PaymentSquareOptions> = {}): Promise<PaymentSquare> {
  attachFetch();
  const payment = PaymentSquare.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t232] a payment of a source id: the token as Bearer, Square-Version, the key in the body', async () => {
    const before = api.requests().length;
    const payment = await connected();
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental',
      customer: { email: 'rider@velo.example', id: 'C-1' },
      capture: 'manual',
      paymentMethod: 'cnon:card-nonce-ok',
      idempotencyKey: 'order-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v2/payments');
    assert.equal(request.headers.authorization, 'Bearer velo-sandbox-token');
    assert.equal(request.headers['square-version'], PAYMENT_SQUARE_API_VERSION);
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      idempotency_key: 'order-1001',
      source_id: 'cnon:card-nonce-ok',
      amount_money: { amount: 1050, currency: 'EUR' },
      autocomplete: false,
      location_id: 'LVELO',
      reference_id: 'R-1001',
      note: 'Bike rental',
      buyer_email_address: 'rider@velo.example',
    });
    testMatch.like(made, { status: 'authorized', reference: 'R-1001' });
  });

  test('[payment-t233] a payment link of an order with its lines', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const checkout = await payment.checkout({
      ...ORDER,
      description: 'Bike rental',
      returnUrl: 'https://velo.example/done',
      customer: { email: 'rider@velo.example' },
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
      idempotencyKey: 'link-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/v2/online-checkout/payment-links');
    testMatch.same(request.body, {
      idempotency_key: 'link-1001',
      order: {
        location_id: 'LVELO',
        reference_id: 'R-1001',
        line_items: [
          { name: 'City bike', quantity: '2', base_price_money: { amount: 300, currency: 'EUR' } },
          { name: 'Helmet', quantity: '1', base_price_money: { amount: 450, currency: 'EUR' } },
        ],
      },
      checkout_options: { redirect_url: 'https://velo.example/done' },
      pre_populated_data: { buyer_email: 'rider@velo.example' },
      payment_note: 'Bike rental',
    });
    assert.ok(checkout.url.startsWith('https://square.link/'));
  });

  test('[payment-t234] complete, cancel and refunds; a full refund reads what is left first', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.capture({ paymentId: 'P7' }), { status: 'succeeded' });
    testMatch.like(await payment.cancel({ paymentId: 'P8' }), { status: 'canceled' });
    await payment.refund({
      paymentId: 'P7',
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged',
    });
    api.next.push(
      paymentOf('P7', 'COMPLETED', { refunded_money: { amount: 300, currency: 'EUR' } }),
    );
    const full = await payment.refund({ paymentId: 'P7' });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      [
        'POST /v2/payments/P7/complete',
        'POST /v2/payments/P8/cancel',
        // A partial refund reads the payment's currency first.
        'GET /v2/payments/P7',
        'POST /v2/refunds',
        'GET /v2/payments/P7',
        'POST /v2/refunds',
      ],
    );
    testMatch.like(requests[3]?.body, {
      payment_id: 'P7',
      amount_money: { amount: 300, currency: 'EUR' },
      reason: 'damaged',
    });
    testMatch.like(full, { status: 'pending', amount: { value: 750, currency: 'EUR' } });
    assert.equal(full.paymentId, 'P7');
  });

  test('[payment-t348] a partial capture lowers the amount with UpdatePayment, then completes', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.capture({
      paymentId: 'P7',
      amount: { value: 800, currency: 'EUR' },
      idempotencyKey: 'capture-7',
    });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      ['GET /v2/payments/P7', 'PUT /v2/payments/P7', 'POST /v2/payments/P7/complete'],
    );
    testMatch.same(requests[1]?.body, {
      idempotency_key: 'capture-7',
      payment: { amount_money: { amount: 800, currency: 'EUR' } },
    });
    const e = await testTool.rejectionOf(
      payment.capture({
        paymentId: 'P7',
        amount: { value: 800, currency: 'EUR' },
        idempotencyKey: 'k'.repeat(46),
      }),
    );
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'idempotency-key');
  });

  test('[payment-t349] the metadata of a payment link goes on its order: at most 10 entries', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const link = { ...ORDER, returnUrl: 'https://velo.example/r' };
    await payment.checkout({ ...link, metadata: { channel: 'web', 'rental-id': 'RN-7' } });
    testMatch.like(api.requests()[before]?.body, {
      order: { metadata: { channel: 'web', 'rental-id': 'RN-7' } },
    });
    const eleven = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [`k${String(index)}`, 'v']),
    );
    for (const metadata of [eleven, { 'a.b': 'x' }, { a: 'x'.repeat(256) }]) {
      const e = await testTool.rejectionOf(payment.checkout({ ...link, metadata }));
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], 'metadata');
    }
    assert.equal(api.requests().length, before + 1);
  });

  test('[payment-t235] statuses: refunded money and a failed card', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [paymentOf('P1', 'PENDING'), { status: 'pending' }],
      [
        paymentOf('P1', 'COMPLETED', { refunded_money: { amount: 50, currency: 'EUR' } }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [
        paymentOf('P1', 'COMPLETED', { refunded_money: { amount: 1050, currency: 'EUR' } }),
        { status: 'refunded' },
      ],
      [
        paymentOf('P1', 'FAILED', { card_details: { errors: [{ code: 'GENERIC_DECLINE' }] } }),
        { status: 'failed', failure: 'GENERIC_DECLINE' },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('P1');
      assert.equal(read.id, 'P1');
      testMatch.like(read, expected);
    }
  });

  test('[payment-t236] refused before the call', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const link = { ...ORDER, returnUrl: 'https://velo.example/r' };
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: '4242424242424242' })],
      ['payment-method', payment.create(ORDER)],
      ['metadata', payment.create({ ...ORDER, paymentMethod: 'cnon:x', metadata: { a: 'b' } })],
      [
        'idempotency-key',
        payment.create({ ...ORDER, paymentMethod: 'cnon:x', idempotencyKey: 'k'.repeat(46) }),
      ],
      [
        'reference',
        payment.create({ ...ORDER, paymentMethod: 'cnon:x', reference: 'r'.repeat(41) }),
      ],
      ['capture', payment.checkout({ ...link, capture: 'manual' })],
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
  test("[payment-t237] the example of Square's docs and a signed event", async () => {
    // Square's documented example: key asdf1234, https://example.com/webhook, {"hello":"world"}.
    const example = await connected({
      webhookSecret: 'asdf1234',
      webhookUrl: 'https://example.com/webhook',
    });
    const [hello] = await example.verify({
      headers: { 'x-square-hmacsha256-signature': '2kRE5qRU2tR+tBGlDwMEw2avJ7QM4ikPYD/PJ3bd9Og=' },
      body: '{"hello":"world"}',
    });
    assert.equal(hello?.type, 'unknown');
    payments.$testReset();
    const payment = await connected();
    const [event] = await payment.verify(notificationOf(UPDATED));
    testMatch.like(event, {
      id: 'e-1',
      type: 'payment.updated',
      paymentId: 'P1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    // Another URL is another signature.
    await assert.rejects(
      payment.verify(notificationOf(UPDATED, KEYS.webhookSecret, 'https://other.example/')),
      PaymentSignatureError,
    );
  });

  test('[payment-t238] a refund event; no key is a developer error', async () => {
    const payment = await connected();
    const [event] = await payment.verify(
      notificationOf({
        type: 'refund.updated',
        event_id: 'e-2',
        data: {
          object: {
            refund: {
              id: 'R1',
              payment_id: 'P1',
              status: 'COMPLETED',
              amount_money: { amount: 50, currency: 'EUR' },
            },
          },
        },
      }),
    );
    testMatch.like(event, { refundId: 'R1', paymentId: 'P1', amount: { value: 50 } });
    const none = PaymentSquare.named('none')
      .configure({ accessToken: 't', locationId: 'L' })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf(UPDATED))),
      'leyyo.payment.square.missing-webhook-secret',
    );
  });
});

describe('disputes', () => {
  test('[payment-t416] reads a dispute: every state, the reason code, the deadline while it is open', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const read = await payment.getDispute('D1');
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'GET /v2/disputes/D1');
    testMatch.same(read, {
      id: 'D1',
      paymentId: 'P1',
      status: 'needs-response',
      providerStatus: 'EVIDENCE_REQUIRED',
      amount: { value: 1050, currency: 'EUR' },
      reason: 'NO_KNOWLEDGE',
      respondBy: new Date('2026-12-31T00:00:00.000Z'),
    });
    const cases: readonly (readonly [string, string, boolean])[] = [
      ['INQUIRY_EVIDENCE_REQUIRED', 'inquiry', true],
      ['INQUIRY_PROCESSING', 'under-review', false],
      ['INQUIRY_CLOSED', 'won', false],
      ['EVIDENCE_REQUIRED', 'needs-response', true],
      ['PROCESSING', 'under-review', false],
      ['WON', 'won', false],
      ['LOST', 'lost', false],
      ['ACCEPTED', 'lost', false],
      // A state the driver does not know.
      ['WAITING_THIRD_PARTY', 'under-review', false],
    ];
    for (const [state, status, isOpen] of cases) {
      api.next.push(disputeOf('D1', state));
      const dispute = await payment.getDispute('D1');
      assert.equal(dispute.status, status, state);
      assert.equal(dispute.providerStatus, state);
      assert.equal(dispute.respondBy !== undefined, isOpen, state);
    }
    // Only what Square tells is set.
    api.next.push({ status: 200, body: { dispute: { id: 'D2', state: 'WON' } } });
    testMatch.same(await payment.getDispute('D2'), {
      id: 'D2',
      status: 'won',
      providerStatus: 'WON',
    });
    api.next.push({ status: 200, body: { dispute: { id: 'D1' } } });
    await assert.rejects(payment.getDispute('D1'), PaymentProviderError);
    api.next.push(errorOf(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND'));
    await assert.rejects(payment.getDispute('D404'), PaymentNotFoundError);
  });

  test('[payment-t417] accepting a dispute is one call without a body or a key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const accepted = await payment.answerDispute({
      disputeId: 'D1',
      action: 'accept',
      idempotencyKey: 'accept-1',
    });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      ['POST /v2/disputes/D1/accept'],
    );
    testMatch.same(requests[0]?.body, {});
    testMatch.like(accepted, { id: 'D1', status: 'lost', providerStatus: 'ACCEPTED' });
    assert.equal(accepted.respondBy, undefined);
  });

  test('[payment-t418] contesting uploads the evidence as a text with the key, then submits it', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const evidence = 'The bike was handed over on 2026-11-20; the rider signed the form.';
    const contested = await payment.answerDispute({
      disputeId: 'D1',
      action: 'contest',
      evidence,
      idempotencyKey: 'contest-1',
    });
    const requests = api.requests().slice(before);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.path}`),
      ['POST /v2/disputes/D1/evidence-text', 'POST /v2/disputes/D1/submit-evidence'],
    );
    testMatch.same(requests[0]?.body, {
      idempotency_key: 'contest-1',
      evidence_type: 'GENERIC_EVIDENCE',
      evidence_text: evidence,
    });
    testMatch.same(requests[1]?.body, {});
    testMatch.like(contested, { id: 'D1', status: 'under-review', providerStatus: 'PROCESSING' });
    // Square's limits: a text of 500 characters, a key of 45.
    const sent = api.requests().length;
    const cases: readonly (readonly [string, string, string])[] = [
      ['evidence', 'e'.repeat(501), 'contest-2'],
      ['idempotency-key', evidence, 'k'.repeat(46)],
    ];
    for (const [field, text, idempotencyKey] of cases) {
      const e = await testTool.rejectionOf(
        payment.answerDispute({
          disputeId: 'D1',
          action: 'contest',
          evidence: text,
          idempotencyKey,
        }),
      );
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, sent);
    await payment.answerDispute({ disputeId: 'D1', action: 'contest', evidence: 'e'.repeat(500) });
    assert.equal(api.requests().length, sent + 2);
    // A failed upload submits nothing.
    api.next.push(errorOf(400, 'INVALID_REQUEST_ERROR', 'BAD_REQUEST'));
    await assert.rejects(
      payment.answerDispute({ disputeId: 'D1', action: 'contest', evidence }),
      PaymentRejectedError,
    );
    assert.equal(api.requests().length, sent + 3);
  });

  test('[payment-t419] the events of a dispute name it and its state, never the status of the payment', async () => {
    const payment = await connected();
    const [created] = await payment.verify(notificationOf(DISPUTED));
    testMatch.same(created, {
      id: 'e-9',
      type: 'dispute.created',
      occurredAt: new Date('2026-12-01T10:00:00Z'),
      disputeId: 'D1',
      disputeStatus: 'needs-response',
      paymentId: 'P1',
      amount: { value: 1050, currency: 'EUR' },
    });
    const cases: readonly (readonly [string, string, string | undefined])[] = [
      ['dispute.state.updated', 'WON', 'won'],
      ['dispute.state.updated', 'LOST', 'lost'],
      ['dispute.state.updated', 'ACCEPTED', 'lost'],
      ['dispute.state.updated', 'INQUIRY_EVIDENCE_REQUIRED', 'inquiry'],
      ['dispute.evidence.created', 'EVIDENCE_REQUIRED', 'needs-response'],
      ['dispute.evidence.deleted', 'PROCESSING', 'under-review'],
      // A state the driver does not know is not guessed in an event.
      ['dispute.state.updated', 'WAITING_THIRD_PARTY', undefined],
    ];
    for (const [type, state, disputeStatus] of cases) {
      const dispute = { ...DISPUTED.data.object.dispute, state };
      const [event] = await payment.verify(
        notificationOf({ ...DISPUTED, type, data: { ...DISPUTED.data, object: { dispute } } }),
      );
      assert.equal(event?.type, type);
      assert.equal(event.disputeId, 'D1');
      assert.equal(event.disputeStatus, disputeStatus, state);
      assert.equal(event.status, undefined);
    }
    // The id of the event's data stands in for a dispute without one.
    const [bare] = await payment.verify(
      notificationOf({
        type: 'dispute.state.updated',
        data: { id: 'D7', object: { dispute: {} } },
      }),
    );
    testMatch.same(bare, { type: 'dispute.state.updated', disputeId: 'D7' });
  });
});

describe('saved customers and methods', () => {
  test("[payment-t420] a customer with the application's id as reference_id; deleting disables its cards first", async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'C-1',
        email: 'rider@velo.example',
        name: 'Deniz Rider',
        phone: '+12025550142',
        ip: '192.0.2.7',
        address: { line: '1 Canal St', city: 'Ghent', country: 'BE', postalCode: '9000' },
      },
      idempotencyKey: 'customer-1',
    });
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /v2/customers');
    testMatch.same(request?.body, {
      idempotency_key: 'customer-1',
      reference_id: 'C-1',
      given_name: 'Deniz Rider',
      email_address: 'rider@velo.example',
      phone_number: '+12025550142',
      address: {
        address_line_1: '1 Canal St',
        locality: 'Ghent',
        postal_code: '9000',
        country: 'BE',
      },
    });
    assert.equal(saved.reference, 'C-1');
    // Square needs a name, an e-mail address or a phone.
    const sent = api.requests().length;
    const e = await testTool.rejectionOf(payment.saveCustomer({ customer: { id: 'C-2' } }));
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
    assert.equal(api.requests().length, sent);
    api.next.push({ status: 200, body: {} });
    await assert.rejects(
      payment.saveCustomer({ customer: { email: 'rider@velo.example' } }),
      PaymentOutcomeUnknownError,
    );
    const first = await payment.saveMethod({
      customerId: saved.id,
      paymentMethod: 'cnon:card-nonce-ok',
    });
    const second = await payment.saveMethod({
      customerId: saved.id,
      paymentMethod: 'cnon:card-nonce-ok',
    });
    const start = api.requests().length;
    await payment.deleteCustomer(saved.id);
    const requests = api.requests().slice(start);
    testMatch.same(
      requests.map((r) => `${r.method} ${r.url}`),
      [
        `GET /v2/cards?customer_id=${saved.id}`,
        `POST /v2/cards/${encodeURIComponent(first.id)}/disable`,
        `POST /v2/cards/${encodeURIComponent(second.id)}/disable`,
        `DELETE /v2/customers/${saved.id}`,
      ],
    );
    testMatch.same(await payment.listMethods(saved.id), []);
  });

  test('[payment-t421] a card on file of a customer from a token, never from a card number', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveMethod({
      customerId: 'C7',
      paymentMethod: 'cnon:card-nonce-ok',
      idempotencyKey: 'card-1',
    });
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /v2/cards');
    testMatch.same(request?.body, {
      idempotency_key: 'card-1',
      source_id: 'cnon:card-nonce-ok',
      card: { customer_id: 'C7' },
    });
    // Only what a receipt shows.
    testMatch.same(saved, {
      id: saved.id,
      customerId: 'C7',
      kind: 'card',
      brand: 'VISA',
      last4: '1111',
      expiryMonth: 11,
      expiryYear: 2030,
    });
    assert.ok(saved.id.startsWith('ccof:'));
    const sent = api.requests().length;
    const cases: readonly (readonly [string, string, string])[] = [
      ['payment-method', '4111111111111111', 'card-2'],
      ['payment-method', 'not a token', 'card-2'],
      ['idempotency-key', 'cnon:card-nonce-ok', 'k'.repeat(46)],
    ];
    for (const [field, paymentMethod, idempotencyKey] of cases) {
      const e = await testTool.rejectionOf(
        payment.saveMethod({ customerId: 'C7', paymentMethod, idempotencyKey }),
      );
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, sent);
    // A card the bank refuses, and an answer without a card.
    api.next.push(errorOf(400, 'PAYMENT_METHOD_ERROR', 'CARD_DECLINED'));
    await assert.rejects(
      payment.saveMethod({ customerId: 'C7', paymentMethod: 'cnon:card-nonce-declined' }),
      PaymentDeclinedError,
    );
    api.next.push({ status: 200, body: {} });
    await assert.rejects(
      payment.saveMethod({ customerId: 'C7', paymentMethod: 'cnon:card-nonce-ok' }),
      PaymentOutcomeUnknownError,
    );
  });

  test('[payment-t422] lists the cards of a customer page by page; forgetting one disables it', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(
      {
        status: 200,
        body: {
          cards: [{ id: 'ccof:a', customer_id: 'C7', card_brand: 'VISA', last_4: '1111' }],
          cursor: 'page-2',
        },
      },
      {
        status: 200,
        body: {
          cards: [
            { id: 'ccof:b', customer_id: 'C7', exp_month: 2, exp_year: 2031 },
            // Without an id it is no method.
            { card_brand: 'MASTERCARD' },
          ],
        },
      },
    );
    const listed = await payment.listMethods('C7');
    testMatch.same(
      api
        .requests()
        .slice(before)
        .map((r) => `${r.method} ${r.url}`),
      ['GET /v2/cards?customer_id=C7', 'GET /v2/cards?customer_id=C7&cursor=page-2'],
    );
    testMatch.same(listed, [
      { id: 'ccof:a', customerId: 'C7', kind: 'card', brand: 'VISA', last4: '1111' },
      { id: 'ccof:b', customerId: 'C7', kind: 'card', expiryMonth: 2, expiryYear: 2031 },
    ]);
    // At most ten pages, whatever Square answers.
    const start = api.requests().length;
    for (let page = 0; page < 12; page++) {
      api.next.push({ status: 200, body: { cards: [], cursor: 'more' } });
    }
    await payment.listMethods('C7');
    assert.equal(api.requests().length, start + 10);
    api.next.length = 0;
    const sent = api.requests().length;
    await payment.deleteMethod({ methodId: 'ccof:a', customerId: 'C7' });
    const [request] = api.requests().slice(sent);
    assert.equal(
      `${String(request?.method)} ${String(request?.path)}`,
      'POST /v2/cards/ccof%3Aa/disable',
    );
    testMatch.same(request?.body, {});
    assert.equal(api.requests().length, sent + 1);
  });

  test('[payment-t423] a card on file is charged with its customer, and refused without one', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const e = await testTool.rejectionOf(payment.create({ ...ORDER, paymentMethod: 'ccof:a' }));
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer-id');
    assert.equal(api.requests().length, before);
    await payment.create({
      ...ORDER,
      paymentMethod: 'ccof:a',
      customerId: 'C7',
      idempotencyKey: 'order-1002',
    });
    testMatch.same(api.requests()[before]?.body, {
      idempotency_key: 'order-1002',
      source_id: 'ccof:a',
      amount_money: { amount: 1050, currency: 'EUR' },
      autocomplete: true,
      location_id: 'LVELO',
      reference_id: 'R-1001',
      customer_id: 'C7',
    });
    // A token of the browser may name its customer too.
    await payment.create({ ...ORDER, paymentMethod: 'cnon:card-nonce-ok', customerId: 'C7' });
    testMatch.like(api.requests()[before + 1]?.body, {
      source_id: 'cnon:card-nonce-ok',
      customer_id: 'C7',
    });
  });
});

describe('errors', () => {
  test('[payment-t239] the codes and categories of Square first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'AUTHENTICATION_ERROR', 'UNAUTHORIZED'), PaymentAuthenticationError],
      [errorOf(403, 'AUTHENTICATION_ERROR', 'INSUFFICIENT_SCOPES'), PaymentAuthenticationError],
      [errorOf(402, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS'), PaymentDeclinedError],
      [errorOf(400, 'PAYMENT_METHOD_ERROR', 'CVV_FAILURE'), PaymentDeclinedError],
      [errorOf(404, 'INVALID_REQUEST_ERROR', 'NOT_FOUND'), PaymentNotFoundError],
      [errorOf(400, 'INVALID_REQUEST_ERROR', 'IDEMPOTENCY_KEY_REUSED'), PaymentConflictError],
      [errorOf(429, 'RATE_LIMIT_ERROR', 'RATE_LIMITED'), PaymentQuotaError],
      [errorOf(400, 'INVALID_REQUEST_ERROR', 'INVALID_VALUE'), PaymentRejectedError],
      [errorOf(500, 'API_ERROR', 'INTERNAL_SERVER_ERROR'), PaymentProviderError],
      [errorOf(503, 'API_ERROR', 'SERVICE_UNAVAILABLE'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('P1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: {} });
    await assert.rejects(payment.get('P1'), PaymentProviderError);
  });

  test('[payment-t240] a server nothing listens on; the sandbox address', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('P1'), PaymentUnavailableError);
    const sandbox = PaymentSquare.named('sandbox')
      .configure({ accessToken: 't', locationId: 'L', isSandbox: true })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, PAYMENT_SQUARE_SANDBOX_URL);
    const empty = PaymentSquare.named('empty')
      .configure({ accessToken: '', locationId: 'L' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(empty.connect()),
      'leyyo.payment.square.missing-token',
    );
  });

  test("[payment-t241] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(402, 'PAYMENT_METHOD_ERROR', 'INSUFFICIENT_FUNDS'));
    const e = await testTool.rejectionOf(payment.get('P1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'INSUFFICIENT_FUNDS');
  });
});

describe('package', () => {
  test('[payment-t242] the config and the addresses', () => {
    assert.equal(PAYMENT_SQUARE_CONFIG, 'leyyo.payment.square.PaymentSquareConfig');
    assert.equal(PAYMENT_SQUARE_BASE_URL, 'https://connect.squareup.com');
    assert.equal(typeof PaymentSquareConfig, 'function');
  });
});

describe('a half-done partial capture', () => {
  test('[payment-t557] a complete that fails after the amount was lowered says so', async () => {
    const payment = await connected();
    api.next.push(
      paymentOf('P7', 'APPROVED'),
      paymentOf('P7', 'APPROVED'),
      errorOf(429, 'RATE_LIMIT_ERROR', 'RATE_LIMITED'),
    );
    const e = await testTool.rejectionOf(
      payment.capture({ paymentId: 'P7', amount: { value: 900, currency: 'EUR' } }),
    );
    assert.ok(e instanceof PaymentQuotaError, String(e));
    assert.equal(e.params['loweredTo'], 900);
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t575] a full refund or a delete whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.refund({ paymentId: 'P7' }),
      () => payment.deleteCustomer('C1'),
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
      body: {
        payment: {
          id: 'P7',
          status: 'COMPLETED',
          total_money: { amount: 100, currency: 'EUR' },
          refunded_money: { amount: 100, currency: 'EUR' },
        },
      },
    });
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'P7' }));
    assert.ok(e instanceof PaymentProviderError, String(e));
    assert.equal(api.requests().length - before, 1);
  });

  test('[payment-t574] the read of the currency a part capture or refund is checked against is no change; out of time it stays a timeout', async () => {
    const amount = { value: 300, currency: 'EUR' };
    const payment = await connected({ callTimeoutMs: 300 });
    for (const change of [
      () => payment.capture({ paymentId: 'P7', amount }),
      () => payment.refund({ paymentId: 'P7', amount }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 502, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(!(e instanceof PaymentOutcomeUnknownError), String(e));
      api.next.push('hang');
      const late = await testTool.rejectionOf(change());
      assert.ok(late instanceof PaymentTimeoutError, String(late));
      assert.equal(api.requests().length - before, 2);
    }
  });
});

describe('a full refund asked again after its answer was lost', () => {
  test('[payment-t596] with its own key, nothing left is an unknown outcome, since the refund may be the one of the key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push({
      status: 200,
      body: {
        payment: {
          id: 'P7',
          status: 'COMPLETED',
          total_money: { amount: 100, currency: 'EUR' },
          refunded_money: { amount: 100, currency: 'EUR' },
        },
      },
    });
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: 'P7', idempotencyKey: 'refund-7' }),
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
    // A payment whose amount cannot be read says nothing of a refund.
    api.next.push({ status: 200, body: { payment: { id: 'P7', status: 'COMPLETED' } } });
    const unread = await testTool.rejectionOf(
      payment.refund({ paymentId: 'P7', idempotencyKey: 'refund-7' }),
    );
    assert.ok(unread instanceof PaymentProviderError, String(unread));
  });
});
