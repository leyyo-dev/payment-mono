import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentConflictError,
  PaymentCurrencyMismatchError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentRejectedError,
  PaymentSignatureError,
  payments,
} from '@leyyo/payment';
import { PaymentMemory } from '@leyyo/payment/testing';
import { paymentSuite } from '@leyyo/payment-testing';

const ORDER = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
};

// The behaviour of every driver, through the memory connection.
paymentSuite(4, async () => {
  const payment = PaymentMemory.create('suite').configure({}).attach();
  await payment.connect();
  const made = await payment.create({ ...ORDER, paymentMethod: 'memory-card' });
  const dispute = payment.dispute(made.id);
  const shared = await payment.create({
    ...ORDER,
    paymentMethod: 'memory-card',
    splits: [{ seller: 'S-1', amount: ORDER.amount }],
  });
  return {
    payment,
    paymentMethod: 'memory-card',
    notification: () => payment.notificationOf(made.id),
    disputeId: dispute.id,
    disputeNotification: () => payment.disputeNotificationOf(dispute.id),
    sellers: ['S-1', 'S-2'],
    heldSplit: { paymentId: shared.id, seller: 'S-1' },
  };
});

describe('memory', () => {
  afterEach(() => {
    payments.$testReset();
  });

  /** A memory connection, open. */
  async function opened(): Promise<PaymentMemory> {
    const payment = PaymentMemory.create().configure({}).attach();
    await payment.connect();
    return payment;
  }

  test('[payment-t96] a payment without a method waits for the customer until complete', async () => {
    const payment = await opened();
    const waiting = await payment.create({ ...ORDER, capture: 'manual' });
    testMatch.like(waiting, { status: 'requires-action', action: { kind: 'client' } });
    testMatch.like(payment.complete(waiting.id), { status: 'authorized' });
    const captured = await payment.capture({ paymentId: waiting.id });
    testMatch.like(captured, { status: 'succeeded', capturedAmount: ORDER.amount });
    assert.throws(() => payment.complete(waiting.id), PaymentRejectedError);
  });

  test('[payment-t97] refunds until nothing is left, then refuses', async () => {
    const payment = await opened();
    const made = await payment.create({ ...ORDER, paymentMethod: 'memory-card' });
    const part = { value: 50, currency: 'EUR' };
    await payment.refund({ paymentId: made.id, amount: part });
    testMatch.like(await payment.get(made.id), {
      status: 'partially-refunded',
      refundedAmount: part,
    });
    await payment.refund({ paymentId: made.id });
    testMatch.like(await payment.get(made.id), {
      status: 'refunded',
      refundedAmount: ORDER.amount,
    });
    await assert.rejects(
      payment.refund({ paymentId: made.id, amount: part }),
      PaymentRejectedError,
    );
    assert.equal(payment.last?.refunds.length, 2);
  });

  test('[payment-t293] a refund in another currency than the payment is refused before it is sent', async () => {
    const payment = await opened();
    const made = await payment.create({ ...ORDER, paymentMethod: 'memory-card' });
    const e = await testTool.rejectionOf(
      payment.refund({ paymentId: made.id, amount: { value: 50, currency: 'USD' } }),
    );
    assert.ok(e instanceof PaymentCurrencyMismatchError, String(e));
    testMatch.like(e.params, {
      driver: 'memory',
      op: 'refund',
      currency: 'USD',
      paymentCurrency: 'EUR',
    });
    assert.equal(payment.last?.refunds.length, 0);
    // The payment's own currency goes through.
    const refund = await payment.refund({
      paymentId: made.id,
      amount: { value: 50, currency: 'EUR' },
    });
    testMatch.like(refund, { amount: { value: 50, currency: 'EUR' } });
  });

  test('[payment-t294] a capture in another currency than the payment is refused before it is sent', async () => {
    const payment = await opened();
    const made = await payment.create({
      ...ORDER,
      paymentMethod: 'memory-card',
      capture: 'manual',
    });
    const e = await testTool.rejectionOf(
      payment.capture({ paymentId: made.id, amount: { value: 50, currency: 'JPY' } }),
    );
    assert.ok(e instanceof PaymentCurrencyMismatchError, String(e));
    testMatch.like(e.params, { op: 'capture', currency: 'JPY', paymentCurrency: 'EUR' });
    testMatch.like(await payment.get(made.id), { status: 'authorized' });
    const taken = await payment.capture({
      paymentId: made.id,
      amount: { value: 50, currency: 'EUR' },
    });
    testMatch.like(taken, { status: 'succeeded' });
  });

  test('[payment-t98] the same key answers the first result; another request with it conflicts', async () => {
    const payment = await opened();
    const keyed = { ...ORDER, paymentMethod: 'memory-card', idempotencyKey: 'order-1001' };
    const first = await payment.create(keyed);
    const again = await payment.create(keyed);
    assert.equal(again.id, first.id);
    assert.equal(payment.records.length, 1);
    const e = await testTool.rejectionOf(
      payment.create({ ...keyed, amount: { value: 2000, currency: 'EUR' } }),
    );
    assert.ok(e instanceof PaymentConflictError);
    // The key of the call is in the error, to repeat it.
    assert.equal(e.params['idempotencyKey'], 'order-1001');
  });

  test('[payment-t99] a checkout is a payment that waits; a cancel voids it', async () => {
    const payment = await opened();
    const checkout = await payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/r' });
    assert.ok(checkout.url.startsWith('https://'));
    const id = checkout.paymentId ?? '';
    testMatch.like(await payment.cancel({ paymentId: id }), { status: 'canceled' });
    await assert.rejects(payment.cancel({ paymentId: id }), PaymentRejectedError);
  });

  test('[payment-t100] an unknown id, a capture above the amount and a forged notification', async () => {
    const payment = await opened();
    await assert.rejects(payment.get('memory-404'), PaymentNotFoundError);
    const made = await payment.create({ ...ORDER, paymentMethod: 'm', capture: 'manual' });
    await assert.rejects(
      payment.capture({ paymentId: made.id, amount: { value: 2000, currency: 'EUR' } }),
      PaymentRejectedError,
    );
    await assert.rejects(
      payment.capture({ paymentId: made.id, amount: { value: 2000, currency: 'TRY' } }),
      PaymentCurrencyMismatchError,
    );
    const valid = payment.notificationOf(made.id);
    const [event] = await payment.verify(valid);
    testMatch.like(event, { paymentId: made.id, status: 'authorized', reference: 'R-1001' });
    const forged = String(valid.body).replace('authorized', 'succeeded');
    await assert.rejects(payment.verify({ ...valid, body: forged }), PaymentSignatureError);
    await assert.rejects(payment.verify({ headers: {}, body: '' }), PaymentInvalidError);
  });

  test('[payment-t388] a dispute is opened, told by a notification, answered once and ended', async () => {
    const payment = await opened();
    const waiting = await payment.create(ORDER);
    assert.throws(() => payment.dispute(waiting.id), PaymentRejectedError);
    const made = await payment.create({ ...ORDER, paymentMethod: 'memory-card' });
    const part = { value: 500, currency: 'EUR' };
    const dispute = payment.dispute(made.id, part);
    testMatch.like(dispute, { paymentId: made.id, status: 'needs-response', amount: part });
    assert.ok(dispute.respondBy !== undefined && dispute.respondBy.getTime() > Date.now());
    const [event] = await payment.verify(payment.disputeNotificationOf(dispute.id));
    testMatch.like(event, {
      type: 'dispute.needs-response',
      disputeId: dispute.id,
      disputeStatus: 'needs-response',
      paymentId: made.id,
      amount: part,
    });
    assert.equal(event?.status, undefined);
    const answer = {
      disputeId: dispute.id,
      action: 'contest',
      evidence: 'The bike was handed over on the day.',
      idempotencyKey: 'dispute-answer-1',
    } as const;
    const contested = await payment.answerDispute(answer);
    testMatch.like(contested, { status: 'under-review' });
    assert.equal(contested.respondBy, undefined);
    // The same key answers the first result again; another answer is refused.
    testMatch.same(await payment.answerDispute(answer), contested);
    const again = await testTool.rejectionOf(
      payment.answerDispute({ disputeId: dispute.id, action: 'accept', idempotencyKey: 'k-9' }),
    );
    assert.ok(again instanceof PaymentRejectedError);
    assert.equal(again.params['idempotencyKey'], 'k-9');
    testMatch.like(payment.resolveDispute(dispute.id, 'won'), { status: 'won' });
    assert.throws(() => payment.resolveDispute(dispute.id, 'lost'), PaymentRejectedError);
    testMatch.like(await payment.getDispute(dispute.id), { status: 'won', providerStatus: 'won' });
    const other = payment.dispute(made.id);
    testMatch.like(await payment.answerDispute({ disputeId: other.id, action: 'accept' }), {
      status: 'lost',
    });
    await assert.rejects(payment.getDispute('memory-dispute-404'), PaymentNotFoundError);
    payment.clear();
    await assert.rejects(payment.getDispute(dispute.id), PaymentNotFoundError);
  });

  test('[payment-t389] a saved method pays only for its customer and goes with it', async () => {
    const payment = await opened();
    const rider = await payment.saveCustomer({
      customer: { id: 'C-1', email: 'rider@velo.example' },
      idempotencyKey: 'customer-C-1',
    });
    testMatch.same(rider, { id: rider.id, reference: 'C-1' });
    // The same key answers the same customer, never a second one.
    const same = await payment.saveCustomer({
      customer: { id: 'C-1', email: 'rider@velo.example' },
      idempotencyKey: 'customer-C-1',
    });
    assert.equal(same.id, rider.id);
    const guest = await payment.saveCustomer({ customer: { name: 'Guest' } });
    assert.equal(guest.reference, undefined);
    const card = await payment.saveMethod({ customerId: rider.id, paymentMethod: 'memory-card' });
    testMatch.like(card, { customerId: rider.id, kind: 'card', last4: '0000' });
    testMatch.same(await payment.listMethods(rider.id), [card]);
    testMatch.same(await payment.listMethods(guest.id), []);
    const paid = await payment.create({ ...ORDER, customerId: rider.id, paymentMethod: card.id });
    testMatch.like(paid, { status: 'succeeded' });
    // Another customer's method, an unknown customer, an unknown method.
    await assert.rejects(
      payment.create({ ...ORDER, customerId: guest.id, paymentMethod: card.id }),
      PaymentRejectedError,
    );
    await assert.rejects(
      payment.saveMethod({ customerId: 'memory-customer-404', paymentMethod: 'memory-card' }),
      PaymentNotFoundError,
    );
    await assert.rejects(
      payment.deleteMethod({ methodId: card.id, customerId: guest.id }),
      PaymentNotFoundError,
    );
    await assert.rejects(payment.listMethods('memory-customer-404'), PaymentNotFoundError);
    await payment.deleteCustomer(rider.id);
    await assert.rejects(payment.deleteCustomer(rider.id), PaymentNotFoundError);
    await assert.rejects(payment.deleteMethod({ methodId: card.id }), PaymentNotFoundError);
    const second = await payment.saveMethod({ customerId: guest.id, paymentMethod: 'memory-card' });
    await payment.deleteMethod({ methodId: second.id });
    testMatch.same(await payment.listMethods(guest.id), []);
  });

  /** An amount in the currency of the tests. */
  const eur = (value: number): { value: number; currency: string } => ({ value, currency: 'EUR' });

  test('[payment-t497] a split payment: a captured part, refunds within the shares, releases', async () => {
    const payment = await opened();
    const made = await payment.create({
      ...ORDER,
      paymentMethod: 'memory-card',
      capture: 'manual',
      splits: [
        { seller: 'S-1', amount: eur(600), fee: eur(50) },
        { seller: 'S-2', amount: eur(400) },
      ],
    });
    const held = await testTool.rejectionOf(
      payment.releaseSplit({ paymentId: made.id, seller: 'S-1' }),
    );
    assert.ok(held instanceof PaymentRejectedError);
    const stranger = await testTool.rejectionOf(
      payment.capture({
        paymentId: made.id,
        amount: eur(500),
        splits: [{ seller: 'S-3', amount: eur(500) }],
      }),
    );
    assert.ok(stranger instanceof PaymentInvalidError);
    assert.equal(stranger.params['field'], 'splits');
    await payment.capture({
      paymentId: made.id,
      amount: eur(500),
      splits: [{ seller: 'S-1', amount: eur(450), fee: eur(50) }],
    });
    testMatch.like(payment.last?.order.splits, [{ seller: 'S-1', amount: { value: 450 } }]);
    const back = {
      paymentId: made.id,
      amount: eur(300),
      splits: [{ seller: 'S-1', amount: eur(270), fee: eur(30) }],
      idempotencyKey: 'back-1',
    };
    const refund = await payment.refund(back);
    // The same key gives back once; more than what is left of the fee is refused.
    testMatch.same(await payment.refund(back), refund);
    await assert.rejects(
      payment.refund({
        paymentId: made.id,
        amount: eur(30),
        splits: [{ seller: 'S-1', amount: eur(5), fee: eur(25) }],
      }),
      PaymentRejectedError,
    );
    const other = await testTool.rejectionOf(
      payment.refund({
        paymentId: made.id,
        amount: eur(10),
        splits: [{ seller: 'S-2', amount: eur(10) }],
      }),
    );
    assert.ok(other instanceof PaymentInvalidError);
    await payment.releaseSplit({ paymentId: made.id, seller: 'S-1' });
    await payment.releaseSplit({ paymentId: made.id, seller: 'S-1' });
    testMatch.same(payment.last?.released, ['S-1']);
    await payment.holdSplit({ paymentId: made.id, seller: 'S-1' });
    await payment.holdSplit({ paymentId: made.id, seller: 'S-1' });
    testMatch.same(payment.last?.released, []);
    assert.equal(payment.last?.refundSplits.length, 1);
  });

  test('[payment-t498] a driver gets each share with its total and its decimal text', async () => {
    const payment = await opened();
    await payment.checkout({
      ...ORDER,
      returnUrl: 'https://velo.example/done',
      splits: [
        { seller: 'S-1', amount: eur(800), fee: eur(50), reference: 'R-1001-1' },
        { seller: 'S-2', amount: eur(200) },
      ],
    });
    assert.equal(payment.records.length, 1);
    const wire = (value: number, decimal: string): object => ({
      ...eur(value),
      exponent: 2,
      decimal,
    });
    testMatch.same(payment.last?.order.splits, [
      {
        seller: 'S-1',
        amount: wire(800, '8.00'),
        fee: wire(50, '0.50'),
        total: wire(850, '8.50'),
        reference: 'R-1001-1',
      },
      { seller: 'S-2', amount: wire(200, '2.00'), total: wire(200, '2.00') },
    ]);
  });
});
