import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { provider } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import type { TestHttpReply, TestHttpRequest } from '@leyyo/test';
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
} from '@leyyo/payment';
import {
  PAYMENT_STRIPE_BASE_URL,
  PAYMENT_STRIPE_CONFIG,
  PaymentStripe,
  PaymentStripeConfig,
  type PaymentStripeOptions,
} from '@leyyo/payment-stripe';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  DISPUTED,
  disputeOf,
  errorOf,
  formOf,
  intentOf,
  KEYS,
  methodOf,
  notificationOf,
  SELLERS,
  StripeMoney,
  SUCCEEDED,
} from './stripe-api.ts';

/** The answers a test puts before those of the fake; `onPost` in order, the next one's turn at `undefined`. */
const current: {
  answer: ((request: TestHttpRequest) => TestHttpReply | undefined) | undefined;
  readonly onPost: (TestHttpReply | undefined)[];
} = { answer: undefined, onPost: [] };

const api = useFakeApi((request) => {
  const reply = request.method === 'POST' ? current.onPost.shift() : undefined;
  return reply ?? current.answer?.(request) ?? answerOf(request, api.delivered);
});

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Stripe connection to the fake, open. */
async function connected(extra: Partial<PaymentStripeOptions> = {}): Promise<PaymentStripe> {
  attachFetch();
  const payment = PaymentStripe.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

/** The requests made since `before`. */
function since(before: number): ReturnType<typeof api.requests> {
  return api.requests().slice(before);
}

describe('requests', () => {
  test('[payment-t244] a confirmed PaymentIntent: a form, the key as Bearer, the idempotency key', async () => {
    const before = api.requests().length;
    const payment = await connected({ apiVersion: '2026-10-28.clover' });
    // No call at connect.
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      description: 'Bike rental',
      metadata: { channel: 'web' },
      capture: 'manual',
      paymentMethod: 'pm_card_visa',
      idempotencyKey: 'order-1001',
      customer: { email: 'rider@velo.example' },
    });
    const [request] = since(before);
    assert.equal(request?.method, 'POST');
    assert.equal(request.path, '/v1/payment_intents');
    assert.equal(request.headers.authorization, 'Bearer sk_test_velo');
    assert.equal(request.headers['idempotency-key'], 'order-1001');
    assert.equal(request.headers['stripe-version'], '2026-10-28.clover');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(formOf(request), {
      amount: '1050',
      currency: 'eur',
      description: 'Bike rental',
      'metadata[channel]': 'web',
      'metadata[reference]': 'R-1001',
      capture_method: 'manual',
      payment_method: 'pm_card_visa',
      confirm: 'true',
      'automatic_payment_methods[enabled]': 'true',
      'automatic_payment_methods[allow_redirects]': 'never',
      'expand[0]': 'latest_charge',
    });
    testMatch.like(made, { status: 'succeeded', amount: { value: 1050, currency: 'EUR' } });
  });

  test('[payment-t245] a Checkout Session with its lines, pages and expiry', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);
    const checkout = await payment.checkout({
      amount: { value: 3500, currency: 'JPY' },
      reference: 'R-1002',
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      customer: { email: 'rider@velo.example' },
      locale: 'ja',
      expiresAt,
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 1500 },
        { name: 'Helmet', quantity: 1, unitAmount: 500 },
      ],
    });
    const [request] = since(before);
    assert.equal(request?.path, '/v1/checkout/sessions');
    testMatch.like(formOf(request), {
      mode: 'payment',
      success_url: 'https://velo.example/done',
      cancel_url: 'https://velo.example/cancel',
      client_reference_id: 'R-1002',
      customer_email: 'rider@velo.example',
      locale: 'ja',
      expires_at: String(Math.floor(expiresAt.getTime() / 1000)),
      'line_items[0][quantity]': '2',
      'line_items[0][price_data][currency]': 'jpy',
      'line_items[0][price_data][unit_amount]': '1500',
      'line_items[0][price_data][product_data][name]': 'City bike',
      'line_items[1][price_data][unit_amount]': '500',
      'payment_intent_data[metadata][reference]': 'R-1002',
    });
    assert.ok(checkout.url.startsWith('https://checkout.stripe.com/'));
    assert.ok(checkout.expiresAt instanceof Date);
  });

  test("[payment-t246] Stripe's own digits: ISK times 100, MGA without decimals, three decimals end in 0", async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.create({ amount: { value: 500, currency: 'ISK' }, reference: 'R-1' });
    await payment.create({ amount: { value: 50000, currency: 'MGA' }, reference: 'R-2' });
    const [isk, mga] = since(before).map((r) => formOf(r)['amount']);
    assert.equal(since(before).length, 2);
    assert.equal(isk, '50000');
    assert.equal(mga, '500');
    for (const amount of [
      { value: 50001, currency: 'MGA' },
      { value: 1005, currency: 'KWD' },
    ]) {
      const e = await testTool.rejectionOf(payment.create({ amount, reference: 'R-3' }));
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], 'amount');
    }
  });

  test('[payment-t247] get, a partial capture, cancel and a refund with its texts in metadata', async () => {
    const payment = await connected();
    const before = api.requests().length;
    testMatch.like(await payment.get('pi_7'), { id: 'pi_7', status: 'authorized' });
    await payment.capture({ paymentId: 'pi_7', amount: { value: 900, currency: 'EUR' } });
    testMatch.like(await payment.cancel({ paymentId: 'pi_8' }), { status: 'canceled' });
    const refund = await payment.refund({
      paymentId: 'pi_7',
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged bike',
      reference: 'RF-1',
      idempotencyKey: 'refund-7',
    });
    // A partial capture and a partial refund read the payment's currency first.
    const [get, captureRead, capture, cancel, refundRead, look, refunded] = since(before);
    // With a key of the caller's own, whether the refund was made before.
    assert.equal(look?.method, 'GET');
    assert.equal(look.path, '/v1/refunds');
    assert.equal(get?.method, 'GET');
    assert.equal(captureRead?.method, 'GET');
    assert.equal(refundRead?.method, 'GET');
    assert.equal(get.url, '/v1/payment_intents/pi_7?expand%5B%5D=latest_charge');
    assert.equal(capture?.path, '/v1/payment_intents/pi_7/capture');
    assert.equal(formOf(capture)['amount_to_capture'], '900');
    assert.equal(cancel?.path, '/v1/payment_intents/pi_8/cancel');
    assert.ok(refunded !== undefined);
    testMatch.same(formOf(refunded), {
      payment_intent: 'pi_7',
      amount: '300',
      'metadata[reason]': 'damaged bike',
      'metadata[reference]': 'RF-1',
      'metadata[refund_key]': createHash('sha256')
        .update('refund-7')
        .digest('base64url')
        .slice(0, 32),
    });
    testMatch.like(refund, { status: 'succeeded', amount: { value: 300, currency: 'EUR' } });
    // Every call that changes something has its own key.
    const keys = [capture, cancel, refunded].map((r) => r.headers['idempotency-key']);
    assert.equal(new Set(keys).size, 3);
  });

  test('[payment-t248] statuses: an action, a failure, refunds of the latest charge', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof intentOf>, Record<string, unknown>][] = [
      [
        intentOf('pi_1', 'requires_action', {
          next_action: { redirect_to_url: { url: 'https://hooks.stripe.com/3ds' } },
        }),
        {
          status: 'requires-action',
          action: { kind: 'redirect', url: 'https://hooks.stripe.com/3ds' },
        },
      ],
      [
        intentOf('pi_1', 'requires_payment_method'),
        { status: 'requires-action', action: { kind: 'client' } },
      ],
      [
        intentOf('pi_1', 'requires_payment_method', {
          last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
        }),
        { status: 'failed', failure: 'insufficient_funds' },
      ],
      [intentOf('pi_1', 'processing'), { status: 'pending' }],
      [
        intentOf('pi_1', 'succeeded', {
          latest_charge: { amount_captured: 1050, amount_refunded: 50 },
        }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [
        intentOf('pi_1', 'succeeded', {
          latest_charge: { amount_captured: 1050, amount_refunded: 1050 },
        }),
        { status: 'refunded' },
      ],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('pi_1');
      assert.equal(read.id, 'pi_1');
      testMatch.like(read, expected);
    }
  });

  test('[payment-t249] refused before the call: a reference key of the metadata, a session too short', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const order = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1' };
    const cases: [string, Promise<unknown>][] = [
      ['metadata', payment.create({ ...order, metadata: { reference: 'x' } })],
      [
        'expires-at',
        payment.checkout({
          ...order,
          returnUrl: 'https://velo.example/r',
          expiresAt: new Date(Date.now() + 60_000),
        }),
      ],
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
  test('[payment-t250] a signed event of a PaymentIntent, of a session and of a refund', async () => {
    const payment = await connected();
    const [succeeded] = await payment.verify(notificationOf(SUCCEEDED));
    testMatch.like(succeeded, {
      id: 'evt_1',
      type: 'payment_intent.succeeded',
      paymentId: 'pi_1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    assert.equal(succeeded?.occurredAt?.getTime(), 1_700_000_000_000);
    const [session] = await payment.verify(
      notificationOf({
        id: 'evt_2',
        type: 'checkout.session.completed',
        data: {
          object: {
            id: 'cs_1',
            payment_intent: 'pi_2',
            client_reference_id: 'R-1002',
            amount_total: 3500,
            currency: 'jpy',
            payment_status: 'paid',
          },
        },
      }),
    );
    testMatch.like(session, {
      checkoutId: 'cs_1',
      paymentId: 'pi_2',
      reference: 'R-1002',
      status: 'succeeded',
      amount: { value: 3500, currency: 'JPY' },
    });
    const [refunded] = await payment.verify(
      notificationOf({
        id: 'evt_3',
        type: 'charge.refunded',
        data: {
          object: {
            payment_intent: 'pi_3',
            amount: 1050,
            amount_captured: 1050,
            amount_refunded: 50,
            currency: 'eur',
          },
        },
      }),
    );
    testMatch.like(refunded, {
      paymentId: 'pi_3',
      status: 'partially-refunded',
      amount: { value: 50 },
    });
  });

  test('[payment-t251] a wrong secret, an old timestamp, a missing header and a rolled secret', async () => {
    const payment = await connected();
    const cases = [
      notificationOf(SUCCEEDED, 'whsec_other'),
      notificationOf(SUCCEEDED, KEYS.webhookSecret, Math.floor(Date.now() / 1000) - 600),
      { headers: { 'stripe-signature': 't=1' }, body: '{}' },
      { headers: {}, body: '{}' },
    ];
    for (const notification of cases) {
      await assert.rejects(payment.verify(notification), PaymentSignatureError);
    }
    // During a roll Stripe signs with both secrets; one match is enough.
    const old = notificationOf(SUCCEEDED, 'whsec_old');
    const current = notificationOf(SUCCEEDED);
    const header = `${String(current.headers['Stripe-Signature'])},${String(old.headers['Stripe-Signature']).split(',')[1] ?? ''}`;
    const events = await payment.verify({
      headers: { 'stripe-signature': header },
      body: current.body,
    });
    assert.equal(events.length, 1);
    const none = PaymentStripe.named('none')
      .configure({ secretKey: KEYS.secretKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(notificationOf(SUCCEEDED))),
      'leyyo.payment.stripe.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t252] the codes and types of Stripe first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [errorOf(401, 'invalid_request_error'), PaymentAuthenticationError],
      [errorOf(402, 'card_error', 'card_declined'), PaymentDeclinedError],
      [errorOf(404, 'invalid_request_error', 'resource_missing'), PaymentNotFoundError],
      [errorOf(400, 'idempotency_error'), PaymentConflictError],
      [errorOf(409, 'invalid_request_error'), PaymentConflictError],
      [errorOf(429, 'invalid_request_error', 'lock_timeout'), PaymentQuotaError],
      [errorOf(400, 'invalid_request_error', 'charge_already_refunded'), PaymentRejectedError],
      [errorOf(500, 'api_error'), PaymentProviderError],
      [errorOf(503, 'api_error'), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('pi_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { object: 'payment_intent' } });
    await assert.rejects(payment.get('pi_1'), PaymentProviderError);
  });

  test('[payment-t253] a server nothing listens on, and a publishable key', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('pi_1'), PaymentUnavailableError);
    const wrong = PaymentStripe.named('wrong').configure({ secretKey: 'pk_test_velo' }).attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.stripe.missing-key',
    );
  });

  test('[payment-t570] a charge the server took, whose answer cannot be read, has an unknown outcome, whatever broke', async () => {
    const replies = {
      'a broken status line': 'HTTP/1.1 abc\r\n\r\n',
      'no HTTP': '\u0000\u0001\u0002 not http\r\n\r\n',
      'a broken chunk':
        'HTTP/1.1 200 OK\r\ntransfer-encoding: chunked\r\ncontent-type: application/json\r\n\r\nzz\r\n{}\r\n',
      'a body cut short':
        'HTTP/1.1 200 OK\r\ncontent-length: 100\r\ncontent-type: application/json\r\n\r\n{"id"',
      'the page of a proxy':
        'HTTP/1.1 200 OK\r\ncontent-length: 13\r\ncontent-type: text/html\r\n\r\n<html></html>',
      'an empty object':
        'HTTP/1.1 200 OK\r\ncontent-length: 2\r\ncontent-type: application/json\r\n\r\n{}',
      'half a JSON':
        'HTTP/1.1 200 OK\r\ncontent-length: 5\r\ncontent-type: application/json\r\n\r\n{"id"',
    };
    const state = { reply: '', taken: 0 };
    const server = createServer((socket) => {
      socket.on('error', () => undefined);
      socket.once('data', () => {
        state.taken++;
        socket.end(state.reply);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      server.close();
    });
    const { port } = server.address() as AddressInfo;
    const payment = await connected({ baseUrl: `http://127.0.0.1:${String(port)}` });
    for (const [name, reply] of Object.entries(replies)) {
      state.reply = reply;
      const before = state.taken;
      const e = await testTool.rejectionOf(
        payment.create({
          amount: { value: 1050, currency: 'EUR' },
          reference: 'R-1001',
          paymentMethod: 'pm_card_visa',
          idempotencyKey: 'k-9',
        }),
      );
      assert.equal(state.taken, before + 1, name);
      assert.ok(e instanceof PaymentOutcomeUnknownError, `${name}: ${String(e)}`);
      assert.equal(e.params['idempotencyKey'], 'k-9');
    }
  });

  test('[payment-t254] a declined card carries the decline code, else the code, as its reason', async () => {
    const payment = await connected();
    api.next.push({
      status: 402,
      body: {
        error: {
          type: 'card_error',
          code: 'card_declined',
          decline_code: 'insufficient_funds',
          message: 'fake',
        },
      },
    });
    const first = await testTool.rejectionOf(payment.get('pi_1'));
    assert.ok(first instanceof PaymentDeclinedError);
    // The connection stays with the service; the payer's reason goes to the caller.
    testMatch.like(first.params, { connection: 'main' });
    assert.deepEqual(first.toPublicJSON().params, { op: 'get', reason: 'insufficient_funds' });
    api.next.push(errorOf(402, 'card_error', 'expired_card'));
    const second = await testTool.rejectionOf(payment.get('pi_1'));
    assert.equal((second as PaymentDeclinedError).params['reason'], 'expired_card');
  });
});

describe('disputes', () => {
  test('[payment-t390] getDispute reads the dispute and maps every status', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const dispute = await payment.getDispute('dp_1');
    const [request] = since(before);
    assert.equal(request?.method, 'GET');
    assert.equal(request.path, '/v1/disputes/dp_1');
    testMatch.same(dispute, {
      id: 'dp_1',
      paymentId: 'pi_1',
      status: 'needs-response',
      providerStatus: 'needs_response',
      amount: { value: 1050, currency: 'EUR' },
      reason: 'fraudulent',
      respondBy: new Date(1_800_000_000_000),
    });
    const statuses = [
      ['warning_needs_response', 'inquiry', true],
      ['warning_under_review', 'under-review', false],
      ['warning_closed', 'won', false],
      ['under_review', 'under-review', false],
      ['won', 'won', false],
      ['lost', 'lost', false],
      ['newer_status', 'under-review', false],
    ] as const;
    for (const [given, status, hasDeadline] of statuses) {
      api.next.push(disputeOf('dp_1', given));
      const read = await payment.getDispute('dp_1');
      assert.equal(read.status, status, given);
      assert.equal(read.providerStatus, given);
      assert.equal(read.respondBy !== undefined, hasDeadline, given);
    }
    api.next.push(errorOf(404, 'invalid_request_error', 'resource_missing'));
    await assert.rejects(payment.getDispute('dp_9'), PaymentNotFoundError);
    api.next.push({ status: 200, body: { id: 'dp_1' } });
    await assert.rejects(payment.getDispute('dp_1'), PaymentProviderError);
  });

  test('[payment-t391] accept closes the dispute; contest submits the text as evidence, each with the key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const lost = await payment.answerDispute({
      disputeId: 'dp_1',
      action: 'accept',
      idempotencyKey: 'dispute-1-accept',
    });
    const contested = await payment.answerDispute({
      disputeId: 'dp_2',
      action: 'contest',
      evidence: 'The bike was handed over on the day.',
      idempotencyKey: 'dispute-2-contest',
    });
    const [close, submit] = since(before);
    assert.equal(close?.method, 'POST');
    assert.equal(close.path, '/v1/disputes/dp_1/close');
    assert.equal(close.headers['idempotency-key'], 'dispute-1-accept');
    assert.equal(close.text, '');
    assert.equal(submit?.path, '/v1/disputes/dp_2');
    assert.equal(submit.headers['idempotency-key'], 'dispute-2-contest');
    testMatch.same(formOf(submit), {
      'evidence[uncategorized_text]': 'The bike was handed over on the day.',
      submit: 'true',
    });
    testMatch.like(lost, { id: 'dp_1', status: 'lost', providerStatus: 'lost' });
    testMatch.like(contested, { id: 'dp_2', status: 'under-review' });
    assert.equal(lost.respondBy, undefined);
    // A dispute that takes no answer any more.
    api.next.push(errorOf(400, 'invalid_request_error', 'dispute_evidence_submission_closed'));
    const e = await testTool.rejectionOf(
      payment.answerDispute({ disputeId: 'dp_1', action: 'accept', idempotencyKey: 'again' }),
    );
    assert.ok(e instanceof PaymentRejectedError);
    assert.equal(e.params['idempotencyKey'], 'again');
  });

  test('[payment-t392] an event of a dispute is not read as its charge', async () => {
    const payment = await connected();
    const [created] = await payment.verify(notificationOf(DISPUTED));
    testMatch.same(created, {
      id: 'evt_2',
      type: 'charge.dispute.created',
      occurredAt: new Date(1_700_000_100_000),
      paymentId: 'pi_1',
      disputeId: 'dp_1',
      disputeStatus: 'needs-response',
      amount: { value: 1050, currency: 'EUR' },
    });
    const closed = {
      ...DISPUTED,
      type: 'charge.dispute.closed',
      data: { object: { ...DISPUTED.data.object, status: 'won' } },
    };
    const [won] = await payment.verify(notificationOf(closed));
    testMatch.like(won, { disputeId: 'dp_1', disputeStatus: 'won' });
    assert.equal(won?.status, undefined);
    const unknown = {
      ...DISPUTED,
      type: 'charge.dispute.updated',
      data: { object: { ...DISPUTED.data.object, status: 'newer_status' } },
    };
    const [updated] = await payment.verify(notificationOf(unknown));
    assert.equal(updated?.disputeId, 'dp_1');
    assert.equal(updated.disputeStatus, undefined);
    // A refund of a charge still tells the payment's status.
    const [paid] = await payment.verify(notificationOf(SUCCEEDED));
    assert.equal(paid?.disputeId, undefined);
  });
});

describe('saved customers and methods', () => {
  test('[payment-t393] saveCustomer keeps the own id in the metadata; deleteCustomer deletes it', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'C-1',
        name: 'Deniz Rider',
        email: 'rider@velo.example',
        phone: '+905550000000',
        ip: '192.0.2.1',
        nationalId: '00000000000',
        address: { line: 'Bisiklet Sk. 1', city: 'Izmir', country: 'TR', postalCode: '35000' },
      },
      idempotencyKey: 'customer-C-1',
    });
    await payment.deleteCustomer(saved.id);
    const [create, remove] = since(before);
    assert.equal(create?.path, '/v1/customers');
    assert.equal(create.headers['idempotency-key'], 'customer-C-1');
    // The IP address and the national id stay with the application.
    testMatch.same(formOf(create), {
      name: 'Deniz Rider',
      email: 'rider@velo.example',
      phone: '+905550000000',
      'address[line1]': 'Bisiklet Sk. 1',
      'address[city]': 'Izmir',
      'address[postal_code]': '35000',
      'address[country]': 'TR',
      'metadata[reference]': 'C-1',
    });
    testMatch.same(saved, { id: saved.id, reference: 'C-1' });
    assert.equal(remove?.method, 'DELETE');
    assert.equal(remove.path, `/v1/customers/${saved.id}`);
    const plain = await payment.saveCustomer({ customer: { email: 'rider@velo.example' } });
    assert.equal(plain.reference, undefined);
    api.next.push(errorOf(404, 'invalid_request_error', 'resource_missing'));
    await assert.rejects(payment.deleteCustomer('cus_9'), PaymentNotFoundError);
  });

  test('[payment-t394] saveMethod attaches a PaymentMethod and answers only what a receipt shows', async () => {
    const payment = await connected();
    const before = api.requests().length;
    for (const token of ['tok_visa', 'card_1', '4242424242424242']) {
      const e = await testTool.rejectionOf(
        payment.saveMethod({ customerId: 'cus_1', paymentMethod: token }),
      );
      assert.ok(e instanceof PaymentInvalidError, token);
      assert.equal(e.params['field'], 'payment-method');
    }
    assert.equal(api.requests().length, before);
    const saved = await payment.saveMethod({
      customerId: 'cus_1',
      paymentMethod: 'pm_card_visa',
      idempotencyKey: 'save-1',
    });
    const [attach] = since(before);
    assert.equal(attach?.path, '/v1/payment_methods/pm_card_visa/attach');
    assert.equal(attach.headers['idempotency-key'], 'save-1');
    testMatch.same(formOf(attach), { customer: 'cus_1' });
    testMatch.same(saved, {
      id: 'pm_card_visa',
      customerId: 'cus_1',
      kind: 'card',
      brand: 'visa',
      last4: '4242',
      expiryMonth: 8,
      expiryYear: 2030,
    });
    api.next.push(errorOf(402, 'card_error', 'card_declined'));
    await assert.rejects(
      payment.saveMethod({ customerId: 'cus_1', paymentMethod: 'pm_card_visa' }),
      PaymentDeclinedError,
    );
  });

  test('[payment-t395] listMethods reads every page; deleteMethod detaches; create pays with the customer', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const debit = {
      id: 'pm_2',
      type: 'sepa_debit',
      customer: 'cus_1',
      sepa_debit: { last4: '3000', fingerprint: 'fp_y' },
    };
    api.next.push(
      { status: 200, body: { has_more: true, data: [methodOf('pm_1', 'cus_1')] } },
      { status: 200, body: { has_more: false, data: [debit, { id: 'pm_3', customer: 'cus_1' }] } },
    );
    const listed = await payment.listMethods('cus_1');
    const [first, second] = since(before);
    assert.equal(first?.method, 'GET');
    assert.equal(first.path, '/v1/customers/cus_1/payment_methods');
    testMatch.same(Object.fromEntries(first.query), { limit: '100' });
    testMatch.same(Object.fromEntries(second?.query ?? []), {
      limit: '100',
      starting_after: 'pm_1',
    });
    testMatch.same(listed.slice(1), [
      { id: 'pm_2', customerId: 'cus_1', kind: 'sepa_debit', last4: '3000' },
      { id: 'pm_3', customerId: 'cus_1', kind: 'unknown' },
    ]);
    const mark = api.requests().length;
    await payment.deleteMethod({ methodId: 'pm_1', customerId: 'cus_1' });
    await payment.create({
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1003',
      customerId: 'cus_1',
      paymentMethod: 'pm_2',
    });
    const [detach, charge] = since(mark);
    assert.equal(detach?.method, 'POST');
    assert.equal(detach.path, '/v1/payment_methods/pm_1/detach');
    assert.ok(charge !== undefined);
    testMatch.like(formOf(charge), {
      customer: 'cus_1',
      payment_method: 'pm_2',
      confirm: 'true',
    });
  });
});

describe('package', () => {
  test('[payment-t255] the config and the default address', () => {
    assert.equal(PAYMENT_STRIPE_CONFIG, 'leyyo.payment.stripe.PaymentStripeConfig');
    assert.equal(PAYMENT_STRIPE_BASE_URL, 'https://api.stripe.com');
    assert.equal(typeof PaymentStripeConfig, 'function');
  });
});

describe('splits', () => {
  /** An amount in the currency of the tests. */
  const eur = (value: number): { value: number; currency: string } => ({ value, currency: 'EUR' });
  const ORDER = { amount: eur(1050), reference: 'R-1001' };
  const SELLER = 'acct_1Velo';

  /** A payment of the seller with a fee of 1.05, as Stripe answers it. */
  const shared = (extra: Readonly<Record<string, unknown>> = {}): ReturnType<typeof intentOf> =>
    intentOf('pi_9', 'succeeded', {
      application_fee_amount: 105,
      transfer_data: { destination: SELLER },
      latest_charge: { id: 'ch_9', amount_captured: 1050, application_fee_amount: 105 },
      ...extra,
    });

  test('[payment-t499] a destination charge: the account, the fee, on both kinds of payment', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const splits = [{ seller: SELLER, amount: eur(945), fee: eur(105), reference: 'S-1' }];
    await payment.create({ ...ORDER, splits });
    await payment.create({ ...ORDER, splits: [{ seller: SELLER, amount: eur(1050) }] });
    await payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/done', splits });
    const [paid, whole, page] = since(before).map(formOf);
    testMatch.like(paid, {
      amount: '1050',
      application_fee_amount: '105',
      'transfer_data[destination]': SELLER,
    });
    assert.equal(whole?.['transfer_data[destination]'], SELLER);
    assert.equal(whole['application_fee_amount'], undefined);
    testMatch.like(page, {
      'payment_intent_data[application_fee_amount]': '105',
      'payment_intent_data[transfer_data][destination]': SELLER,
    });
    const sent = api.requests().length;
    for (const wrong of [
      [{ seller: 'velo', amount: eur(1050) }],
      [
        { seller: SELLER, amount: eur(1000) },
        { seller: 'velo', amount: eur(50) },
      ],
      [
        { seller: SELLER, amount: eur(1000), reference: 'S'.repeat(500) },
        { seller: 'acct_2Velo', amount: eur(50) },
      ],
    ]) {
      const e = await testTool.rejectionOf(payment.create({ ...ORDER, splits: wrong }));
      assert.ok(e instanceof PaymentInvalidError);
      assert.equal(e.params['field'], 'splits');
    }
    assert.equal(api.requests().length, sent);
  });

  test('[payment-t500] a refund and a capture with splits say only what Stripe can do', async () => {
    const payment = await connected();
    /** The form of the change `run` sends, each read before it answered with `intent`. */
    const sentBy = async (
      run: () => Promise<unknown>,
      intent = shared(),
    ): Promise<Readonly<Record<string, string>>> => {
      const before = api.requests().length;
      // The base reads the payment for its currency, the driver for its seller.
      api.next.push(intent, intent);
      await run();
      const last = since(before).at(-1);
      assert.equal(last?.method, 'POST');
      return formOf(last);
    };
    const refund = (amount: number, fee?: number, seller = SELLER): Promise<unknown> =>
      payment.refund({
        paymentId: 'pi_9',
        amount: eur(amount),
        splits: [
          {
            seller,
            amount: eur(amount - (fee ?? 0)),
            ...(fee === undefined ? {} : { fee: eur(fee) }),
          },
        ],
      });
    // The seller bears all of it; then the fee goes back in proportion.
    const alone = await sentBy(() => refund(500));
    testMatch.like(alone, { amount: '500', reverse_transfer: 'true' });
    assert.equal(alone['refund_application_fee'], undefined);
    testMatch.like(await sentBy(() => refund(500, 50)), {
      amount: '500',
      reverse_transfer: 'true',
      refund_application_fee: 'true',
    });
    const capture = (fee?: number): Promise<unknown> =>
      payment.capture({
        paymentId: 'pi_9',
        amount: eur(500),
        splits: [
          {
            seller: SELLER,
            amount: eur(500 - (fee ?? 0)),
            ...(fee === undefined ? {} : { fee: eur(fee) }),
          },
        ],
      });
    testMatch.like(await sentBy(() => capture(40)), {
      amount_to_capture: '500',
      application_fee_amount: '40',
    });
    // Another proportion, another seller, a capture that leaves the fee of the whole.
    for (const run of [
      () => refund(500, 60),
      () => refund(500, undefined, 'acct_2Velo'),
      () => capture(),
    ]) {
      const before = api.requests().length;
      api.next.push(shared(), shared());
      const e = await testTool.rejectionOf(run());
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], 'splits');
      assert.ok(since(before).every((r) => r.method === 'GET'));
    }
  });

  const [ONE, TWO] = SELLERS;
  const SHARES = [
    { seller: 'acct_1Velo', amount: eur(600), reference: 'S-1' },
    { seller: TWO, amount: eur(400), fee: eur(50) },
  ];
  /** The money of a payment of several sellers, answered by the fake until the test ends. */
  const kept = (extra: Readonly<Record<string, unknown>> = {}): StripeMoney => {
    const money = new StripeMoney();
    current.answer = (request) =>
      request.path.startsWith('/v1/payment_intents/pi_split')
        ? money.intentOf('pi_split', extra)
        : money.answerOf(request);
    onTestFinished(() => {
      current.answer = undefined;
    });
    return money;
  };
  /** The changes `run` sends: the path, the key and the form. */
  const changesOf = async (
    run: () => Promise<unknown>,
  ): Promise<readonly { path: string; key: string; form: Readonly<Record<string, string>> }[]> => {
    const before = api.requests().length;
    await run();
    return since(before)
      .filter((r) => r.method === 'POST')
      .map((r) => ({
        path: r.path,
        key: String(r.headers['idempotency-key']),
        form: formOf(r),
      }));
  };

  test('[payment-t539] several sellers: the shares in the metadata, a transfer by releaseSplit, its reversal by holdSplit, once each', async () => {
    const payment = await connected();
    const [made] = await changesOf(() =>
      payment.create({ ...ORDER, splits: SHARES, idempotencyKey: 'order-1' }),
    );
    testMatch.like(made?.form, {
      transfer_group: 'leyyo_order-1',
      [`metadata[split_${ONE}]`]: '600 S-1',
      [`metadata[split_${TWO}]`]: '400',
      'metadata[reference]': 'R-1001',
    });
    assert.equal(made?.form['transfer_data[destination]'], undefined);
    assert.equal(made?.form['application_fee_amount'], undefined);
    const taken = await testTool.rejectionOf(
      payment.create({ ...ORDER, metadata: { split_x: '1' } }),
    );
    assert.ok(taken instanceof PaymentInvalidError);
    assert.equal(taken.params['field'], 'metadata');

    const money = kept();
    const split = { paymentId: 'pi_split', seller: 'acct_1Velo' };
    testMatch.same(await changesOf(() => payment.releaseSplit(split)), [
      {
        path: '/v1/transfers',
        key: `leyyo-release-pi_split-${ONE}-0-0`,
        form: {
          amount: '600',
          currency: 'eur',
          destination: ONE,
          source_transaction: 'ch_pi_split',
          'metadata[reference]': 'S-1',
        },
      },
    ]);
    testMatch.same(await changesOf(() => payment.releaseSplit(split)), []);
    testMatch.same(await changesOf(() => payment.holdSplit(split)), [
      { path: '/v1/transfers/tr_1/reversals', key: 'leyyo-hold-tr_1-0-0', form: { amount: '600' } },
    ]);
    testMatch.same(await changesOf(() => payment.holdSplit(split)), []);
    // Released again: another key, so Stripe does not answer the first transfer.
    const [again] = await changesOf(() => payment.releaseSplit(split));
    assert.equal(again?.key, `leyyo-release-pi_split-${ONE}-1-0`);
    assert.equal(money.transfers.length, 2);

    // A failure Stripe saved is tried under the next key; one of its own side is not.
    const other = { paymentId: 'pi_split', seller: TWO };
    const failure = (status: number, replayed: boolean): TestHttpReply => ({
      ...errorOf(status, 'invalid_request_error', 'account_invalid'),
      headers: replayed ? { 'Idempotent-Replayed': 'true' } : {},
    });
    current.onPost.push(failure(400, true));
    testMatch.same(
      (await changesOf(() => payment.releaseSplit(other))).map((c) => c.key),
      [`leyyo-release-pi_split-${TWO}-0-0`, `leyyo-release-pi_split-${TWO}-0-1`],
    );
    money.transfers.pop();
    for (const [status, cls] of [
      [400, PaymentRejectedError],
      [500, PaymentOutcomeUnknownError],
    ] as const) {
      current.onPost.push(failure(status, status === 500), failure(status, true));
      const before = api.requests().length;
      const e = await testTool.rejectionOf(payment.releaseSplit(other));
      assert.ok(e instanceof cls, String(e));
      assert.equal(new Set(since(before).map((r) => r.headers['idempotency-key'])).size, 2);
    }

    // Not paid yet, given back whole, one seller who has the money already.
    for (const extra of [
      { status: 'requires_capture' },
      { latest_charge: { id: 'ch_1', amount_captured: 1050, amount_refunded: 1050 } },
    ]) {
      kept(extra);
      const e = await testTool.rejectionOf(payment.releaseSplit(split));
      assert.ok(e instanceof PaymentRejectedError);
      assert.equal(e.params['reason'], 'not-paid');
    }
    kept({ transfer_data: { destination: ONE }, metadata: {} });
    testMatch.same(await changesOf(() => payment.releaseSplit(split)), []);
    const held = await testTool.rejectionOf(payment.holdSplit(split));
    assert.ok(held instanceof PaymentRejectedError);
    assert.equal(held.params['reason'], 'destination-charge');
  });

  test('[payment-t540] several sellers: a refund takes back only what a seller got above the rest, and goes on after a failure; a captured part has its own shares', async () => {
    const payment = await connected();
    const money = kept();
    await payment.releaseSplit({ paymentId: 'pi_split', seller: 'acct_1Velo' });
    const refund = (one: number, two: number, idempotencyKey: string): Promise<unknown> =>
      payment.refund({
        paymentId: 'pi_split',
        amount: eur(one + two),
        splits: [
          { seller: 'acct_1Velo', amount: eur(one) },
          { seller: TWO, amount: eur(two) },
        ],
        idempotencyKey,
      });
    // The second seller got nothing yet: only the first gives back.
    const changes = await changesOf(() => refund(200, 100, 'back-1'));
    testMatch.same(
      changes.map((c) => c.path),
      ['/v1/refunds', '/v1/transfers/tr_1/reversals'],
    );
    testMatch.like(changes[0]?.form, {
      amount: '300',
      [`metadata[split_${ONE}]`]: '200',
      [`metadata[split_${TWO}]`]: '100',
      'metadata[split_key]': 'back-1',
    });
    testMatch.same(changes[1]?.form, { amount: '200' });
    // The same call again: no second refund, nothing more from the seller.
    testMatch.same(await changesOf(() => refund(200, 100, 'back-1')), []);
    // Its key with other shares or another amount: nothing is sent.
    for (const [one, two] of [
      [100, 200],
      [100, 100],
    ] as const) {
      testMatch.same(
        await changesOf(async () => {
          const e = await testTool.rejectionOf(refund(one, two, 'back-1'));
          assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
          assert.equal(e.params['reason'], 'unknown-key');
        }),
        [],
      );
    }
    // The other seller gets the rest.
    const [rest] = await changesOf(() =>
      payment.releaseSplit({ paymentId: 'pi_split', seller: TWO }),
    );
    assert.equal(rest?.form['amount'], '300');

    const above = await testTool.rejectionOf(refund(401, 1, 'back-2'));
    assert.ok(above instanceof PaymentRejectedError);
    assert.equal(above.params['reason'], 'above-share');

    // The refund is made and a seller has no money: told, and the same call goes on.
    const poor = errorOf(400, 'invalid_request_error', 'balance_insufficient');
    current.onPost.push(undefined, poor, poor);
    const failed = await testTool.rejectionOf(refund(100, 50, 'back-3'));
    assert.ok(failed instanceof PaymentProviderError, String(failed));
    testMatch.like(failed.params, { reason: 'not-taken-back', refundId: 're_2', sellers: [ONE] });
    assert.equal(money.refunds.length, 2);
    testMatch.same(
      (await changesOf(() => refund(100, 50, 'back-3'))).map((c) => [c.path, c.form['amount']]),
      [['/v1/transfers/tr_1/reversals', '100']],
    );

    const [capture] = await changesOf(() =>
      payment.capture({
        paymentId: 'pi_split',
        amount: eur(500),
        splits: [{ seller: 'acct_1Velo', amount: eur(450), fee: eur(50) }],
      }),
    );
    testMatch.same(capture?.form, {
      amount_to_capture: '500',
      [`metadata[split_${ONE}]`]: '450 S-1',
      [`metadata[split_${TWO}]`]: '0',
      'expand[0]': 'latest_charge',
    });
    const stranger = await testTool.rejectionOf(
      payment.capture({
        paymentId: 'pi_split',
        amount: eur(500),
        splits: [{ seller: 'acct_3Velo', amount: eur(500) }],
      }),
    );
    assert.ok(stranger instanceof PaymentInvalidError);
    assert.equal(stranger.params['field'], 'splits');
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t582] a release, a hold or a shared refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.releaseSplit({ paymentId: 'pi_split', seller: 'acct_1Velo' }),
      () => payment.holdSplit({ paymentId: 'pi_split', seller: 'acct_1Velo' }),
      () =>
        payment.refund({
          paymentId: 'pi_split',
          amount: { value: 100, currency: 'EUR' },
          splits: [{ seller: 'acct_1Velo', amount: { value: 100, currency: 'EUR' } }],
        }),
    ]) {
      const before = api.requests().length;
      api.next.push({ status: 503, body: {} });
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentUnavailableError, String(e));
      assert.equal(api.requests().length - before, 1);
    }
  });
});

describe('a refund asked again after Stripe forgot its key', () => {
  const refundKey = createHash('sha256').update('refund-7').digest('base64url').slice(0, 32);
  const own = { idempotencyKey: 'refund-7', amount: { value: 300, currency: 'EUR' } };
  const list = (...data: object[]): { status: number; body: object } => ({
    status: 200,
    body: { data, has_more: false },
  });
  const made = {
    id: 're_1',
    status: 'succeeded',
    amount: 300,
    currency: 'eur',
    payment_intent: 'pi_7',
    metadata: { refund_key: refundKey },
  };

  test('[payment-t611] the refund of the key is answered, never made twice; a key known with another body is unknown', async () => {
    const payment = await connected();
    const intent = intentOf('pi_7', 'succeeded');
    const posts = (from: number): TestHttpRequest[] =>
      since(from).filter((r) => r.method === 'POST');
    const before = api.requests().length;
    api.next.push(intent, list(made));
    testMatch.like(await payment.refund({ paymentId: 'pi_7', ...own }), { id: 're_1' });
    assert.equal(posts(before).length, 0);
    api.next.push(intent, list({ ...made, status: 'failed' }));
    await payment.refund({ paymentId: 'pi_7', ...own });
    const [sent] = posts(before);
    assert.ok(sent !== undefined);
    assert.equal(formOf(sent)['metadata[refund_key]'], refundKey);
    api.next.push(
      intent,
      list(),
      { status: 400, body: { error: { type: 'idempotency_error' } } },
      list(),
    );
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'pi_7', ...own }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    assert.equal(e.params['reason'], 'unknown-key');
  });

  test('[payment-t630] a refund of the key with another amount, or a list too long to read, sends nothing', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const refund = (): Promise<unknown> => payment.refund({ paymentId: 'pi_7', ...own });
    api.next.push(intentOf('pi_7', 'succeeded'), list({ ...made, amount: 200 }));
    await unknown(refund());
    const page = { status: 200, body: { data: [{ ...made, metadata: {} }], has_more: true } };
    api.next.push(intentOf('pi_7', 'succeeded'), ...Array.from({ length: 10 }, () => page));
    await unknown(refund());
    assert.equal(api.next.length, 0);
    assert.ok(since(before).every((r) => r.method === 'GET'));
  });
});
