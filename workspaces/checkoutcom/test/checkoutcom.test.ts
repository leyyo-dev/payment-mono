import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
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
  PAYMENT_CHECKOUTCOM_CONFIG,
  PaymentCheckoutcom,
  PaymentCheckoutcomConfig,
  type PaymentCheckoutcomOptions,
} from '@leyyo/payment-checkoutcom';
import { attachFetch, useFakeApi } from './fake-api.ts';
import {
  answerOf,
  CAPTURED,
  CUSTOMER,
  DISPUTED,
  disputeOf,
  errorOf,
  instrumentOf,
  KEYS,
  notificationOf,
  paymentOf,
} from './checkoutcom-api.ts';

const api = useFakeApi((request) => answerOf(request, api.delivered));

/** What the metadata of a refund keeps of the key `refund-7`. */
const refundKey = createHash('sha256').update('refund-7').digest('base64url').slice(0, 32);

afterEach(() => {
  payments.$testReset();
  provider.$testClear('http-client');
  api.next.length = 0;
});

/** A Checkout.com connection to the fake, open. */
async function connected(
  extra: Partial<PaymentCheckoutcomOptions> = {},
): Promise<PaymentCheckoutcom> {
  attachFetch();
  const payment = PaymentCheckoutcom.configure({ ...KEYS, baseUrl: api.url(), ...extra }).attach();
  await payment.connect();
  return payment;
}

const ORDER = { amount: { value: 1050, currency: 'EUR' }, reference: 'R-1001' };

describe('requests', () => {
  test('[payment-t119] a payment with a token: JSON, the key as Bearer, the idempotency key', async () => {
    const before = api.requests().length;
    const payment = await connected();
    // No call at connect.
    assert.equal(api.requests().length, before);
    const made = await payment.create({
      ...ORDER,
      description: 'Bike rental',
      customer: { email: 'rider@velo.example' },
      metadata: { channel: 'web' },
      capture: 'manual',
      paymentMethod: 'tok_velotest',
      returnUrl: 'https://velo.example/done',
      idempotencyKey: 'order-1001',
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/payments');
    assert.equal(request.headers.authorization, 'Bearer sk_sbox_velo');
    assert.equal(request.headers['cko-idempotency-key'], 'order-1001');
    assert.equal(request.headers['correlation-id'], undefined);
    testMatch.same(request.body, {
      source: { type: 'token', token: 'tok_velotest' },
      amount: 1050,
      currency: 'EUR',
      reference: 'R-1001',
      description: 'Bike rental',
      processing_channel_id: 'pc_velo',
      metadata: { channel: 'web' },
      customer: { email: 'rider@velo.example' },
      capture: false,
      success_url: 'https://velo.example/done',
      failure_url: 'https://velo.example/done',
      '3ds': { enabled: true },
    });
    testMatch.like(made, { id: 'pay_1', status: 'authorized' });
    const stored = await payment.create({ ...ORDER, paymentMethod: 'src_velo' });
    assert.equal(stored.status, 'succeeded');
    testMatch.like(api.requests().at(-1)?.body, { source: { type: 'id', id: 'src_velo' } });
  });

  test('[payment-t120] a Hosted Payments Page with its products and pages', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const checkout = await payment.checkout({
      ...ORDER,
      customer: CUSTOMER,
      returnUrl: 'https://velo.example/done',
      cancelUrl: 'https://velo.example/cancel',
      locale: 'en-GB',
      items: [
        { name: 'City bike', quantity: 2, unitAmount: 300 },
        { name: 'Helmet', quantity: 1, unitAmount: 450 },
      ],
    });
    const [request] = api.requests().slice(before);
    assert.equal(request?.path, '/hosted-payments');
    testMatch.like(request.body, {
      billing: { address: { country: 'GB' } },
      products: [
        { name: 'City bike', quantity: 2, price: 300 },
        { name: 'Helmet', quantity: 1, price: 450 },
      ],
      capture: true,
      locale: 'en-GB',
      success_url: 'https://velo.example/done',
      failure_url: 'https://velo.example/cancel',
      cancel_url: 'https://velo.example/cancel',
    });
    assert.ok(checkout.url.startsWith('https://pay.sandbox.checkout.com/page/hpp_'));
  });

  test('[payment-t121] capture, void and refund are actions; the payment is read after them', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.capture({
      paymentId: 'pay_7',
      amount: { value: 900, currency: 'EUR' },
      idempotencyKey: 'capture-7',
    });
    await payment.cancel({ paymentId: 'pay_8' });
    const part = await payment.refund({
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'EUR' },
      reference: 'RF-1',
      idempotencyKey: 'refund-7',
    });
    const full = await payment.refund({ paymentId: 'pay_7', idempotencyKey: 'refund-7' });
    const calls = api
      .requests()
      .slice(before)
      .map((r) => `${r.method} ${r.path}`);
    testMatch.same(calls, [
      // A partial capture and a partial refund read the payment's currency first.
      'GET /payments/pay_7',
      // With a key of the caller's own: whether it was done before.
      'GET /payments/pay_7/actions',
      'POST /payments/pay_7/captures',
      'GET /payments/pay_7',
      'POST /payments/pay_8/voids',
      'GET /payments/pay_8',
      'GET /payments/pay_7',
      'GET /payments/pay_7/actions',
      'POST /payments/pay_7/refunds',
      'GET /payments/pay_7',
      'GET /payments/pay_7/actions',
      'POST /payments/pay_7/refunds',
    ]);
    const bodies = api
      .requests()
      .slice(before)
      .map((r) => r.body);
    assert.equal(bodies.length, 12);
    const captureKey = createHash('sha256').update('capture-7').digest('base64url').slice(0, 32);
    testMatch.same(bodies[2], { amount: 900, metadata: { captureKey } });
    testMatch.same(bodies[8], { amount: 300, reference: 'RF-1', metadata: { refundKey } });
    // The full refund names what is left to refund.
    testMatch.same(bodies[11], { amount: 1050, metadata: { refundKey } });
    testMatch.like(part, { status: 'pending', amount: { value: 300, currency: 'EUR' } });
    testMatch.like(full, { status: 'pending', amount: { value: 1050, currency: 'EUR' } });
  });

  test('[payment-t122] statuses: 3-D Secure, declined, refunds', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof paymentOf>, Record<string, unknown>][] = [
      [
        paymentOf('pay_1', 'Pending', {
          _links: { redirect: { href: 'https://3ds2-sbox.checkout.com/interceptor/x' } },
        }),
        { status: 'requires-action', action: { kind: 'redirect' } },
      ],
      [
        paymentOf('pay_1', 'Declined', { response_code: '20051' }),
        { status: 'failed', failure: '20051' },
      ],
      [paymentOf('pay_1', 'Voided'), { status: 'canceled' }],
      [
        paymentOf('pay_1', 'Partially Refunded', {
          balances: { total_captured: 1050, total_refunded: 50 },
        }),
        { status: 'partially-refunded', refundedAmount: { value: 50 } },
      ],
      [paymentOf('pay_1', 'Expired'), { status: 'expired' }],
    ];
    for (const [reply, expected] of cases) {
      api.next.push(reply);
      const read = await payment.get('pay_1');
      assert.equal(read.id, 'pay_1');
      testMatch.like(read, expected);
    }
  });

  test("[payment-t354] Checkout.com's digits: CLP times 100, KWD with a last 0, JPY as is, nine digits at most", async () => {
    const payment = await connected();
    const before = api.requests().length;
    // CLP has no decimals in ISO 4217; Checkout.com wants two, ending in 00.
    api.next.push(paymentOf('pay_clp', 'Authorized', { amount: 150000, currency: 'CLP' }));
    const clp = await payment.create({
      amount: { value: 1500, currency: 'CLP' },
      reference: 'R-1',
      paymentMethod: 'tok_velo',
    });
    await payment.create({
      amount: { value: 1050, currency: 'KWD' },
      reference: 'R-2',
      paymentMethod: 'tok_velo',
    });
    await payment.create({
      amount: { value: 1050, currency: 'JPY' },
      reference: 'R-3',
      paymentMethod: 'tok_velo',
    });
    testMatch.same(
      api
        .requests()
        .slice(before)
        .map((r) => (r.body as { amount: number }).amount),
      [150000, 1050, 1050],
    );
    // The answer is read back in ISO 4217 units.
    testMatch.like(clp, { amount: { value: 1500, currency: 'CLP' } });
    api.next.push(
      paymentOf('pay_clp', 'Captured', {
        amount: 150000,
        currency: 'CLP',
        balances: { total_captured: 150000, total_refunded: 50000, available_to_refund: 100000 },
      }),
    );
    testMatch.like(await payment.get('pay_clp'), {
      amount: { value: 1500 },
      capturedAmount: { value: 1500 },
      refundedAmount: { value: 500, currency: 'CLP' },
    });
    const sent = api.requests().length;
    for (const amount of [
      { value: 1051, currency: 'KWD' },
      { value: 1_000_000_000, currency: 'EUR' },
      { value: 10_000_000, currency: 'CLP' },
    ]) {
      const e = await testTool.rejectionOf(
        payment.create({ amount, reference: 'R-4', paymentMethod: 'tok_velo' }),
      );
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], 'amount');
    }
    assert.equal(api.requests().length, sent);
  });

  test('[payment-t355] the reason of a refund goes into its metadata', async () => {
    const payment = await connected();
    const before = api.requests().length;
    await payment.refund({
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'EUR' },
      reason: 'damaged bike',
      reference: 'RF-2',
      idempotencyKey: 'refund-7',
    });
    await payment.refund({
      paymentId: 'pay_7',
      amount: { value: 300, currency: 'EUR' },
      idempotencyKey: 'refund-7',
    });
    const refunds = api
      .requests()
      .slice(before)
      .filter((r) => r.path.endsWith('/refunds'));
    testMatch.same(refunds[0]?.body, {
      amount: 300,
      reference: 'RF-2',
      metadata: { reason: 'damaged bike', refundKey },
    });
    testMatch.same(refunds[1]?.body, { amount: 300, metadata: { refundKey } });
    assert.equal(refunds.length, 2);
  });

  test('[payment-t123] refused before the call: a raw value as the source, a page without a country', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const cases: [string, Promise<unknown>][] = [
      ['payment-method', payment.create({ ...ORDER, paymentMethod: '4242424242424242' })],
      ['payment-method', payment.create(ORDER)],
      ['customer', payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/r' })],
    ];
    for (const [field, running] of cases) {
      const e = await testTool.rejectionOf(running);
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    assert.equal(api.requests().length, before);
  });
});

describe('disputes', () => {
  test('[payment-t404] a dispute is read from the Disputes API and mapped, status by status', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push(disputeOf('dsp_7', 'evidence_required', { amount: 150000, currency: 'CLP' }));
    const dispute = await payment.getDispute('dsp_7');
    const [request] = api.requests().slice(before);
    assert.equal(request?.method, 'GET');
    assert.equal(request.path, '/disputes/dsp_7');
    assert.equal(request.headers['cko-idempotency-key'], undefined);
    testMatch.same(dispute, {
      id: 'dsp_7',
      paymentId: 'pay_1',
      status: 'needs-response',
      providerStatus: 'evidence_required',
      // Checkout.com's two digits of CLP, read back into ISO 4217 units.
      amount: { value: 1500, currency: 'CLP' },
      reason: '10.4',
      respondBy: new Date('2026-12-31T18:00:00Z'),
    });
    const cases: [string, string][] = [
      ['evidence_required', 'needs-response'],
      ['evidence_under_review', 'under-review'],
      ['arbitration_under_review', 'under-review'],
      ['arb_evidence_submitted', 'under-review'],
      ['won', 'won'],
      ['arbitration_won', 'won'],
      ['canceled', 'won'],
      ['resolved', 'won'],
      ['lost', 'lost'],
      ['arbitration_lost', 'lost'],
      ['accepted', 'lost'],
      ['expired', 'lost'],
      // A status the driver does not know.
      ['something_new', 'under-review'],
    ];
    for (const [status, expected] of cases) {
      api.next.push(disputeOf('dsp_7', status));
      const read = await payment.getDispute('dsp_7');
      assert.equal(read.status, expected, status);
      assert.equal(read.providerStatus, status);
      // The day the evidence is due only while it is asked for.
      assert.equal(read.respondBy !== undefined, expected === 'needs-response', status);
    }
    api.next.push(errorOf(404));
    await assert.rejects(payment.getDispute('dsp_0'), PaymentNotFoundError);
    api.next.push({ status: 200, body: { id: 'dsp_7' } });
    await assert.rejects(payment.getDispute('dsp_7'), PaymentProviderError);
  });

  test('[payment-t405] an accepted dispute: a POST without a body and without a key, then the dispute read', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const dispute = await payment.answerDispute({
      disputeId: 'dsp_accept',
      action: 'accept',
      idempotencyKey: 'dispute-0001',
    });
    const calls = api.requests().slice(before);
    testMatch.same(
      calls.map((r) => `${r.method} ${r.path}`),
      ['POST /disputes/dsp_accept/accept', 'GET /disputes/dsp_accept'],
    );
    assert.equal(calls[0]?.text, '');
    // The Disputes API takes no idempotency key.
    assert.equal(calls[0].headers['cko-idempotency-key'], undefined);
    testMatch.like(dispute, { id: 'dsp_accept', status: 'lost', providerStatus: 'accepted' });
    assert.equal(dispute.respondBy, undefined);
    assert.ok(!payment.idempotentOperations.includes('answer-dispute'));
    assert.ok(payment.idempotentOperations.includes('refund'));
    // So the error of an answer carries no key to call again with.
    api.next.push(errorOf(409, ['dispute_already_accepted']));
    const e = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: 'dsp_accept',
        action: 'accept',
        idempotencyKey: 'dispute-0001',
      }),
    );
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.params['idempotencyKey'], undefined);
    assert.equal(e.toPublicJSON().params['reason'], 'dispute_already_accepted');
  });

  test('[payment-t406] a contested dispute: the text attached, then submitted, then the dispute read', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const evidence = 'The bike was handed over on 2026-12-01; the rider signed for it.';
    const dispute = await payment.answerDispute({
      disputeId: 'dsp_contest',
      action: 'contest',
      evidence,
    });
    const calls = api.requests().slice(before);
    testMatch.same(
      calls.map((r) => `${r.method} ${r.path}`),
      [
        'PUT /disputes/dsp_contest/evidence',
        'POST /disputes/dsp_contest/evidence',
        'GET /disputes/dsp_contest',
      ],
    );
    testMatch.same(calls[0]?.body, { additional_evidence_text: evidence });
    assert.equal(calls[1]?.text, '');
    for (const call of calls) {
      assert.equal(call.headers['cko-idempotency-key'], undefined);
    }
    testMatch.like(dispute, {
      id: 'dsp_contest',
      status: 'under-review',
      providerStatus: 'evidence_under_review',
    });
    // An evidence text field takes 500 characters at most.
    const sent = api.requests().length;
    const fits = await payment.answerDispute({
      disputeId: 'dsp_fits',
      action: 'contest',
      evidence: 'x'.repeat(500),
    });
    assert.equal(fits.status, 'under-review');
    assert.equal(api.requests().length, sent + 3);
    const e = await testTool.rejectionOf(
      payment.answerDispute({
        disputeId: 'dsp_long',
        action: 'contest',
        evidence: 'x'.repeat(501),
      }),
    );
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'evidence');
    assert.equal(api.requests().length, sent + 3);
    // Nothing is submitted when attaching the evidence fails.
    api.next.push(errorOf(422, ['dispute_already_under_review']));
    await assert.rejects(
      payment.answerDispute({ disputeId: 'dsp_contest', action: 'contest', evidence }),
      PaymentRejectedError,
    );
    assert.equal(api.requests().length, sent + 4);
  });

  test('[payment-t407] the events of a dispute name it, its payment and where it stands, never a payment status', async () => {
    const payment = await connected();
    const [required] = await payment.verify(notificationOf(DISPUTED));
    testMatch.same(required, {
      id: 'evt_2',
      type: 'dispute_evidence_required',
      paymentId: 'pay_1',
      disputeId: 'dsp_1',
      disputeStatus: 'needs-response',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
      occurredAt: new Date('2026-12-15T15:20:32Z'),
    });
    const cases: [string, string | undefined][] = [
      // Not yet known whether evidence is asked for.
      ['dispute_received', undefined],
      ['dispute_evidence_required', 'needs-response'],
      ['dispute_evidence_submitted', 'under-review'],
      ['dispute_evidence_acknowledged_by_scheme', 'under-review'],
      ['dispute_arbitration_sent_to_scheme', 'under-review'],
      ['dispute_arbitration_evidence_submitted', 'under-review'],
      ['dispute_won', 'won'],
      ['dispute_arbitration_won', 'won'],
      ['dispute_canceled', 'won'],
      ['dispute_resolved', 'won'],
      ['dispute_lost', 'lost'],
      ['dispute_arbitration_lost', 'lost'],
      ['dispute_accepted', 'lost'],
      ['dispute_expired', 'lost'],
    ];
    for (const [type, expected] of cases) {
      const [event] = await payment.verify(notificationOf({ ...DISPUTED, type }));
      assert.equal(event?.type, type);
      assert.equal(event.disputeId, 'dsp_1', type);
      assert.equal(event.paymentId, 'pay_1', type);
      assert.equal(event.disputeStatus, expected, type);
      assert.equal(event.status, undefined, type);
      assert.equal(event.refundId, undefined, type);
    }
    // An event of a payment names no dispute.
    const [captured] = await payment.verify(notificationOf(CAPTURED));
    assert.equal(captured?.disputeId, undefined);
    assert.equal(captured?.disputeStatus, undefined);
    assert.equal(captured?.status, 'succeeded');
  });
});

describe('saved customers and methods', () => {
  test("[payment-t473] a customer with its e-mail address, the application's id in the metadata; no key; a taken address is a conflict", async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveCustomer({
      customer: {
        id: 'C-1',
        email: 'rider@velo.example',
        name: 'Deniz Rider',
        phone: '+12025550142',
      },
      idempotencyKey: 'customer-1',
    });
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /customers');
    // Checkout.com lists no idempotency key for its customers.
    assert.equal(request?.headers['cko-idempotency-key'], undefined);
    testMatch.same(request?.body, {
      email: 'rider@velo.example',
      name: 'Deniz Rider',
      metadata: { reference: 'C-1' },
    });
    assert.ok(saved.id.startsWith('cus_'));
    assert.equal(saved.reference, 'C-1');
    // Checkout.com requires the e-mail address.
    const sent = api.requests().length;
    const e = await testTool.rejectionOf(
      payment.saveCustomer({ customer: { id: 'C-2', name: 'Deniz Rider' } }),
    );
    assert.ok(e instanceof PaymentInvalidError, String(e));
    assert.equal(e.params['field'], 'customer');
    assert.equal(api.requests().length, sent);
    api.next.push(errorOf(422, ['customer_email_already_exists']));
    const taken = await testTool.rejectionOf(
      payment.saveCustomer({ customer: { email: 'rider@velo.example' } }),
    );
    assert.ok(taken instanceof PaymentConflictError, String(taken));
    // A failed save names no key to repeat it with.
    assert.equal(taken.params['idempotencyKey'], undefined);
    api.next.push({ status: 201, body: {} });
    await assert.rejects(
      payment.saveCustomer({ customer: { email: 'rider@velo.example' } }),
      PaymentOutcomeUnknownError,
    );
    await payment.deleteCustomer(saved.id);
    const last = api.requests().at(-1);
    assert.equal(`${String(last?.method)} ${String(last?.path)}`, `DELETE /customers/${saved.id}`);
    api.next.push({ status: 404 });
    await assert.rejects(payment.deleteCustomer('cus_gone'), PaymentNotFoundError);
  });

  test('[payment-t474] an instrument of a customer from a token, listed from the customer, paid by its id, deleted', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const saved = await payment.saveMethod({ customerId: 'cus_7', paymentMethod: 'tok_velotest' });
    const [request] = api.requests().slice(before);
    assert.equal(`${String(request?.method)} ${String(request?.path)}`, 'POST /instruments');
    assert.equal(request?.headers['cko-idempotency-key'], undefined);
    testMatch.same(request?.body, {
      type: 'token',
      token: 'tok_velotest',
      customer: { id: 'cus_7' },
    });
    // Never more of the card than a receipt shows.
    testMatch.same(saved, {
      id: saved.id,
      customerId: 'cus_7',
      kind: 'card',
      brand: 'VISA',
      last4: '4242',
      expiryMonth: 6,
      expiryYear: 2030,
    });
    // The instrument Checkout.com keeps already comes with 200; last4 as its examples show it.
    api.next.push({ status: 200, body: instrumentOf('src_kept', { last4: 42 }) });
    const kept = await payment.saveMethod({ customerId: 'cus_7', paymentMethod: 'tok_velotest' });
    testMatch.like(kept, { id: 'src_kept', customerId: 'cus_7', last4: '0042' });
    const sent = api.requests().length;
    for (const paymentMethod of ['4242424242424242', 'src_velo', 'tok velo']) {
      const e = await testTool.rejectionOf(
        payment.saveMethod({ customerId: 'cus_7', paymentMethod }),
      );
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], 'payment-method');
    }
    assert.equal(api.requests().length, sent);
    api.next.push({ status: 201, body: {} });
    await assert.rejects(
      payment.saveMethod({ customerId: 'cus_7', paymentMethod: 'tok_velotest' }),
      PaymentOutcomeUnknownError,
    );
    const listed = await payment.listMethods('cus_7');
    assert.equal(api.requests().at(-1)?.path, '/customers/cus_7');
    testMatch.same(
      listed.map((i) => i.id),
      [saved.id],
    );
    assert.equal(listed[0]?.customerId, 'cus_7');
    await payment.create({ ...ORDER, paymentMethod: saved.id, customerId: 'cus_7' });
    testMatch.like(api.requests().at(-1)?.body, {
      source: { type: 'id', id: saved.id },
      customer: { id: 'cus_7' },
    });
    await payment.deleteMethod({ methodId: saved.id, customerId: 'cus_7' });
    const last = api.requests().at(-1);
    assert.equal(
      `${String(last?.method)} ${String(last?.path)}`,
      `DELETE /instruments/${saved.id}`,
    );
    testMatch.same(await payment.listMethods('cus_7'), []);
    api.next.push({ status: 404 });
    await assert.rejects(payment.deleteMethod({ methodId: 'src_gone' }), PaymentNotFoundError);
  });
});

describe('notifications', () => {
  test('[payment-t124] a signed event, an upper-case signature, a wrong key', async () => {
    const payment = await connected();
    const [event] = await payment.verify(notificationOf(CAPTURED));
    testMatch.like(event, {
      id: 'evt_1',
      type: 'payment_captured',
      paymentId: 'pay_1',
      status: 'succeeded',
      amount: { value: 1050, currency: 'EUR' },
      reference: 'R-1001',
    });
    const valid = notificationOf(CAPTURED);
    const upper = String(valid.headers['Cko-Signature']).toUpperCase();
    assert.equal(
      (await payment.verify({ ...valid, headers: { 'cko-signature': upper } })).length,
      1,
    );
    await assert.rejects(payment.verify(notificationOf(CAPTURED, 'other')), PaymentSignatureError);
    const none = PaymentCheckoutcom.named('none')
      .configure({ secretKey: KEYS.secretKey, baseUrl: api.url() })
      .attach();
    await none.connect();
    assert.equal(
      await testTool.rejectionCodeOf(none.verify(valid)),
      'leyyo.payment.checkoutcom.missing-webhook-secret',
    );
  });
});

describe('errors', () => {
  test('[payment-t125] the codes of Checkout.com first, then the status', async () => {
    const payment = await connected();
    const cases: [ReturnType<typeof errorOf>, PaymentErrorClass][] = [
      [{ status: 401 }, PaymentAuthenticationError],
      [errorOf(404), PaymentNotFoundError],
      [errorOf(422, ['payment_not_found']), PaymentNotFoundError],
      [errorOf(409), PaymentConflictError],
      [errorOf(422, ['amount_invalid']), PaymentRejectedError],
      [errorOf(429), PaymentQuotaError],
      [errorOf(500), PaymentProviderError],
      [errorOf(502), PaymentUnavailableError],
    ];
    for (const [reply, cls] of cases) {
      api.next.push(reply);
      const e = await testTool.rejectionOf(payment.get('pay_1'));
      assert.ok(e instanceof cls, `${String(reply.status)}: ${String(e)}`);
    }
    api.next.push({ status: 200, body: { id: 'pay_1' } });
    await assert.rejects(payment.get('pay_1'), PaymentProviderError);
  });

  test('[payment-t126] a server nothing listens on, a public key, the hosts of the keys', async () => {
    const payment = await connected({ baseUrl: 'http://127.0.0.1:9' });
    await assert.rejects(payment.get('pay_1'), PaymentUnavailableError);
    const wrong = PaymentCheckoutcom.named('wrong')
      .configure({ secretKey: 'pk_sbox_velo' })
      .attach();
    assert.equal(
      await testTool.rejectionCodeOf(wrong.connect()),
      'leyyo.payment.checkoutcom.missing-key',
    );
    const sandbox = PaymentCheckoutcom.named('sandbox')
      .configure({ secretKey: 'sk_sbox_x', prefix: 'velo1' })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, 'https://velo1.api.sandbox.checkout.com');
    const live = PaymentCheckoutcom.named('live').configure({ secretKey: 'sk_x' }).attach();
    await live.connect();
    assert.equal(live.native.baseUrl, 'https://api.checkout.com');
  });

  test('[payment-t127] a key of the previous platform goes without Bearer; its sandbox key to the sandbox', async () => {
    const previous = 'sk_test_fde517a8-3f01-41ef-b4bd-4282384b0a64';
    const payment = await connected({ secretKey: previous });
    const before = api.requests().length;
    await payment.get('pay_1');
    const [request] = api.requests().slice(before);
    assert.equal(request?.headers.authorization, previous);
    // Told by the option over the key's shape.
    payments.$testReset();
    const forced = await connected({ secretKey: 'sk_sbox_velo', platform: 'previous' });
    await forced.get('pay_1');
    assert.equal(api.requests().at(-1)?.headers.authorization, 'sk_sbox_velo');
    payments.$testReset();
    const bearer = await connected({ secretKey: previous, platform: 'nas' });
    await bearer.get('pay_1');
    assert.equal(api.requests().at(-1)?.headers.authorization, `Bearer ${previous}`);
    const sandbox = PaymentCheckoutcom.named('previous-sandbox')
      .configure({ secretKey: previous })
      .attach();
    await sandbox.connect();
    assert.equal(sandbox.native.baseUrl, 'https://api.sandbox.checkout.com');
    const live = PaymentCheckoutcom.named('previous-live')
      .configure({ secretKey: 'sk_fde517a8-3f01-41ef-b4bd-4282384b0a64' })
      .attach();
    await live.connect();
    assert.equal(live.native.baseUrl, 'https://api.checkout.com');
  });

  test("[payment-t128] the provider's code of a failure is the reason of the mapped class", async () => {
    const payment = await connected();
    api.next.push(errorOf(422, ['card_declined']));
    const e = await testTool.rejectionOf(payment.get('pay_1'));
    assert.ok(e instanceof BaseError, String(e));
    assert.equal(e.toPublicJSON().params['reason'], 'card_declined');
  });
});

describe('package', () => {
  test('[payment-t129] the config', () => {
    assert.equal(PAYMENT_CHECKOUTCOM_CONFIG, 'leyyo.payment.checkoutcom.PaymentCheckoutcomConfig');
    assert.equal(typeof PaymentCheckoutcomConfig, 'function');
  });
});

describe('a change made, its read after it failed', () => {
  test('[payment-t560] a capture or a void accepted whose payment cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [
      () => payment.capture({ paymentId: 'pay_7' }),
      () => payment.cancel({ paymentId: 'pay_7' }),
    ]) {
      api.next.push({ status: 202, body: { action_id: 'act_1' } }, errorOf(429));
      const e = await testTool.rejectionOf(change());
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
    }
  });
});

describe('a change that fails before it is sent', () => {
  test('[payment-t587] a full refund whose first read fails is told as that read, never as an unknown outcome', async () => {
    const payment = await connected();
    for (const change of [() => payment.refund({ paymentId: 'pay_7' })]) {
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
        id: 'pay_7',
        status: 'Refunded',
        currency: 'EUR',
        balances: { available_to_refund: 0 },
      },
    });
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'pay_7' }));
    assert.ok(e instanceof PaymentProviderError, String(e));
    assert.equal(api.requests().length - before, 1);
  });
});

describe('a dispute answered, its read after it failed', () => {
  test('[payment-t588] an answer the provider took whose dispute cannot be read is an unknown outcome', async () => {
    const payment = await connected();
    for (const status of [404, 429]) {
      const before = api.requests().length;
      api.next.push({ status: 202, body: {} }, { status, body: {} });
      const e = await testTool.rejectionOf(
        payment.answerDispute({ disputeId: 'dsp_1', action: 'accept' }),
      );
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'not-read-back');
      assert.equal(api.requests().length - before, 2);
    }
  });
});

describe('a full refund asked again after its answer was lost', () => {
  const refunded = {
    status: 200,
    body: {
      id: 'pay_7',
      status: 'Refunded',
      currency: 'EUR',
      amount: 1050,
      balances: { available_to_refund: 0 },
    },
  };

  const own = { idempotencyKey: 'refund-7' };

  test('[payment-t597] the refund of its own key is answered; one of its reference only is named, never answered', async () => {
    const payment = await connected();
    // The key goes with every refund.
    await payment.refund({ paymentId: 'pay_7', reference: 'RF-1', reason: 'broken', ...own });
    testMatch.like(api.requests().at(-1)?.body, { metadata: { reason: 'broken', refundKey } });
    const mine = { id: 'act_2', type: 'Refund', amount: 600, approved: true, reference: 'RF-1' };
    const other = { id: 'act_0', type: 'Refund', amount: 400, approved: true, reference: 'RF-1' };
    const start = api.requests().length;
    api.next.push(refunded, {
      status: 200,
      body: [other, { ...mine, metadata: { refundKey } }],
    });
    testMatch.same(await payment.refund({ paymentId: 'pay_7', reference: 'RF-1', ...own }), {
      id: 'act_2',
      paymentId: 'pay_7',
      status: 'pending',
      providerStatus: 'accepted',
      amount: { value: 600, currency: 'EUR' },
    });
    assert.deepEqual(
      api
        .requests()
        .slice(start)
        .map((r) => `${r.method} ${r.path}`),
      ['GET /payments/pay_7', 'GET /payments/pay_7/actions'],
    );
    // A refund of the reference may be another call's: its id is told, not its answer.
    for (const [request, params] of [
      [{ reference: 'RF-1', ...own }, { refundId: 'act_0' }],
      [{ reference: 'RF-1' }, { refundId: 'act_0' }],
      [own, {}],
    ] as const) {
      const before = api.requests().length;
      api.next.push(refunded, { status: 200, body: [other] });
      const e = await testTool.rejectionOf(payment.refund({ paymentId: 'pay_7', ...request }));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      testMatch.like(e.params, { reason: 'nothing-left', ...params });
      assert.equal('refundId' in e.params, 'refundId' in params);
      assert.ok(
        api
          .requests()
          .slice(before)
          .every((r) => r.method === 'GET'),
      );
    }
  });

  test('[payment-t605] a payment that was never captured is refused, not an unknown outcome, also with its own key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    api.next.push({
      status: 200,
      body: {
        id: 'pay_7',
        status: 'Authorized',
        currency: 'EUR',
        amount: 1050,
        balances: { total_captured: 0, available_to_refund: 0 },
      },
    });
    const e = await testTool.rejectionOf(payment.refund({ paymentId: 'pay_7', ...own }));
    assert.ok(e instanceof PaymentRejectedError, String(e));
    assert.equal(e.params['reason'], 'not-captured');
    assert.equal(api.requests().length - before, 1);
  });
});

describe('a change asked again after Checkout.com forgot its key', () => {
  const EUR = { value: 400, currency: 'EUR' };
  const read = {
    status: 200,
    body: {
      id: 'pay_7',
      status: 'Partially Refunded',
      currency: 'EUR',
      amount: 1000,
      balances: { total_captured: 1000, available_to_refund: 600 },
    },
  };
  const own = { paymentId: 'pay_7', idempotencyKey: 'refund-7' };
  const actions = (...list: object[]): { status: number; body: object } => ({
    status: 200,
    body: list,
  });
  const posts = (from: number): number =>
    api
      .requests()
      .slice(from)
      .filter((r) => r.method === 'POST').length;

  test('[payment-t610] a part refund or a part capture is answered with the one of its key', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const refund = { id: 'act_2', type: 'Refund', amount: 400, metadata: { refundKey } };
    for (const amount of [EUR, undefined]) {
      api.next.push(read, actions(refund));
      testMatch.like(await payment.refund({ ...own, ...(amount && { amount }) }), {
        id: 'act_2',
        amount: EUR,
      });
    }
    const capture = { id: 'act_1', type: 'Capture', amount: 400 };
    const mark = { captureKey: refundKey };
    api.next.push(read, actions({ ...capture, metadata: mark }), read);
    testMatch.like(await payment.capture({ ...own, amount: EUR }), { id: 'pay_7' });
    assert.equal(posts(before), 0);
    api.next.push(read, actions(capture, { ...capture, approved: false, metadata: mark }));
    await payment.capture({ ...own, amount: EUR });
    assert.equal(posts(before), 1);
    const sent = api
      .requests()
      .slice(before)
      .find((r) => r.method === 'POST');
    testMatch.like(sent?.body, { amount: 400, metadata: mark });
  });

  test('[payment-t616] a key Checkout.com knows with another body is looked up, never told as refused', async () => {
    const payment = await connected();
    const reused = {
      status: 422,
      body: { error_type: 'request_invalid', error_codes: ['idempotency_key_reused'] },
    };
    api.next.push(read, actions(), reused, actions());
    const e = await testTool.rejectionOf(payment.refund({ ...own, amount: EUR }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'unknown-key', idempotencyKey: 'refund-7' });
  });

  test('[payment-t629] the key of a change of another amount is never answered with it, and nothing is sent', async () => {
    const payment = await connected();
    const before = api.requests().length;
    const unknown = async (call: Promise<unknown>): Promise<void> => {
      const e = await testTool.rejectionOf(call);
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'unknown-key');
    };
    const other = { ...own, amount: { value: 650, currency: 'EUR' } };
    const metadata = { refundKey, captureKey: refundKey };
    api.next.push(read, actions({ id: 'act_2', type: 'Refund', amount: 400, metadata }));
    await unknown(payment.refund(other));
    api.next.push(read, actions({ id: 'act_1', type: 'Capture', amount: 400, metadata }));
    await unknown(payment.capture(other));
    assert.equal(posts(before), 0);
  });
});
