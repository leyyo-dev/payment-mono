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
  return {
    payment,
    paymentMethod: 'memory-card',
    notification: () => payment.notificationOf(made.id),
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
});
