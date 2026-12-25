import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { errorTexts } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentCurrencyMismatchError,
  PaymentDeclinedError,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentTimeoutError,
  PaymentUnavailableError,
  PaymentUnsupportedError,
  payments,
  type PaymentErrorClass,
} from '@leyyo/payment';
import { fakeLibraryError, FakePayment, KeylessPayment } from './fake.ts';

afterEach(() => {
  payments.$testReset();
});

const ORDER = {
  amount: { value: 1050, currency: 'EUR' },
  reference: 'R-1001',
};

/** A fake connection, open. */
async function opened(callTimeoutMs?: number): Promise<FakePayment> {
  const payment = FakePayment.create()
    .configure(callTimeoutMs === undefined ? {} : { callTimeoutMs })
    .attach();
  await payment.connect();
  return payment;
}

describe('requests', () => {
  test('[payment-t84] the driver gets the request checked, with decimals, a key and one item', async () => {
    const payment = await opened();
    await payment.create({ ...ORDER, description: 'Bike rental' });
    const [wire] = payment.native.wires;
    testMatch.like(wire, {
      amount: { value: 1050, currency: 'EUR', exponent: 2, decimal: '10.50' },
      reference: 'R-1001',
      capture: 'automatic',
      hasItems: false,
      items: [
        {
          name: 'Bike rental',
          quantity: 1,
          unitAmount: { value: 1050, decimal: '10.50' },
          total: { value: 1050 },
        },
      ],
    });
    assert.match(wire?.idempotencyKey ?? '', /^[0-9a-f-]{36}$/);
  });

  test('[payment-t85] items are kept with their totals; a JPY amount has no decimals', async () => {
    const payment = await opened();
    await payment.checkout({
      amount: { value: 3500, currency: 'JPY' },
      reference: 'R-1002',
      returnUrl: 'http://localhost:4200/return',
      idempotencyKey: 'order-1002',
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: 1500 },
        { name: 'Helmet', quantity: 1, unitAmount: 500 },
      ],
    });
    testMatch.like(payment.native.wires[0], {
      idempotencyKey: 'order-1002',
      amount: { decimal: '3500', exponent: 0 },
      hasItems: true,
      items: [{ id: 'bike', total: { value: 3000, decimal: '3000' } }, { name: 'Helmet' }],
    });
    assert.equal(payment.native.wires.length, 1);
  });

  test('[payment-t86] invalid requests never reach the driver', async () => {
    const payment = await opened();
    const cases: [string, Parameters<FakePayment['create']>[0]][] = [
      ['amount', { ...ORDER, amount: { value: -5, currency: 'EUR' } }],
      ['amount', { ...ORDER, amount: { value: 2 ** 53, currency: 'EUR' } }],
      ['currency', { ...ORDER, amount: { value: 5, currency: 'HRK' } }],
      ['reference', { ...ORDER, reference: 'x'.repeat(65) }],
      ['description', { ...ORDER, description: ' ' }],
      ['customer', { ...ORDER, customer: { phone: '02025550142' } }],
      ['customer', { ...ORDER, customer: { ip: '999.1.1.1' } }],
      ['customer', { ...ORDER, customer: { address: { line: 'x', city: 'y', country: 'tr' } } }],
      ['items', { ...ORDER, items: [] }],
      ['items', { ...ORDER, items: [{ name: 'a', quantity: 0, unitAmount: 1050 }] }],
      [
        'metadata',
        {
          ...ORDER,
          metadata: Object.fromEntries([...Array(51).keys()].map((k) => [`k${String(k)}`, 'v'])),
        },
      ],
      ['cancel-url', { ...ORDER, cancelUrl: 'https://user:pass@velo.example/' }],
      ['locale', { ...ORDER, locale: 'English' }],
      ['payment-method', { ...ORDER, paymentMethod: '' }],
    ];
    for (const [field, request] of cases) {
      const e = await testTool.rejectionOf(payment.create(request));
      assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
      assert.equal(e.params['field'], field);
    }
    const checkout = await testTool.rejectionOf(
      payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/r', expiresAt: new Date(0) }),
    );
    assert.ok(checkout instanceof PaymentInvalidError);
    assert.equal(checkout.params['field'], 'expires-at');
    assert.equal(payment.native.wires.length, 0);
  });
});

describe('features', () => {
  test('[payment-t87] what the driver lacks is unsupported; a manual capture without capture is invalid', async () => {
    const payment = await opened();
    assert.equal(payment.supports('create'), true);
    assert.equal(payment.supports('refund'), false);
    await assert.rejects(payment.get('pay-1'), PaymentUnsupportedError);
    await assert.rejects(payment.refund({ paymentId: 'pay-1' }), PaymentUnsupportedError);
    await assert.rejects(payment.verify({ headers: {}, body: '{}' }), PaymentUnsupportedError);
    const e = await testTool.rejectionOf(payment.create({ ...ORDER, capture: 'manual' }));
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'capture');
  });

  test('[payment-t387] disputes, customers and saved methods are refused by a driver without them; their changes have an unknown outcome', async () => {
    const payment = await opened();
    const lacking: readonly (readonly [string, () => Promise<unknown>])[] = [
      ['get-dispute', () => payment.getDispute('dp-1')],
      ['answer-dispute', () => payment.answerDispute({ disputeId: 'dp-1', action: 'accept' })],
      ['saved-customers', () => payment.saveCustomer({ customer: { id: 'C-1' } })],
      ['saved-customers', () => payment.deleteCustomer('cus-1')],
      ['saved-methods', () => payment.saveMethod({ paymentMethod: 'tok-1' })],
      ['saved-methods', () => payment.listMethods('cus-1')],
      ['saved-methods', () => payment.deleteMethod({ methodId: 'pm-1' })],
    ];
    for (const [feature, run] of lacking) {
      const e = await testTool.rejectionOf(run());
      assert.ok(e instanceof PaymentUnsupportedError, `${feature}: ${String(e)}`);
      assert.equal(e.params['op'], feature);
    }
    // A provider's customer id means nothing to a driver that keeps no customers.
    const e = await testTool.rejectionOf(payment.create({ ...ORDER, customerId: 'cus-1' }));
    assert.ok(e instanceof PaymentInvalidError);
    assert.equal(e.params['field'], 'customer-id');
    assert.equal(payment.native.wires.length, 0);
    const failed = fakeLibraryError({ status: 503 });
    for (const op of [
      'answer-dispute',
      'save-customer',
      'delete-customer',
      'save-method',
      'delete-method',
    ]) {
      assert.ok(payment.mapError(failed, op) instanceof PaymentOutcomeUnknownError, op);
    }
    for (const op of ['get-dispute', 'list-methods']) {
      assert.ok(payment.mapError(failed, op) instanceof PaymentUnavailableError, op);
    }
    // The deletes carry no key: they are safe to repeat by themselves.
    testMatch.same(payment.idempotentOperations, [
      'create',
      'checkout',
      'capture',
      'cancel',
      'refund',
      'answer-dispute',
      'save-customer',
      'save-method',
      'release-split',
      'hold-split',
    ]);
  });

  test('[payment-t88] a feature listed without its method is a developer error', async () => {
    const payment = await opened();
    assert.equal(
      await testTool.rejectionCodeOf(payment.cancel({ paymentId: 'pay-1' })),
      'leyyo.payment.missing-operation',
    );
  });
});

describe('errors and limits', () => {
  test('[payment-t89] statuses and network codes of the library map to the classes', async () => {
    const payment = await opened();
    const cases: [{ status?: number; code?: string }, PaymentErrorClass][] = [
      [{ status: 400 }, PaymentRejectedError],
      [{ status: 401 }, PaymentAuthenticationError],
      [{ status: 402 }, PaymentDeclinedError],
      [{ status: 403 }, PaymentAuthenticationError],
      [{ status: 404 }, PaymentNotFoundError],
      [{ status: 409 }, PaymentConflictError],
      [{ status: 418 }, PaymentRejectedError],
      [{ status: 429 }, PaymentQuotaError],
      // A change the provider failed on its side may have been made.
      [{ status: 500 }, PaymentOutcomeUnknownError],
      [{ status: 501 }, PaymentProviderError],
      // An answer that cannot be read, and one of a proxy in between.
      [{ status: 200 }, PaymentOutcomeUnknownError],
      [{ status: 302 }, PaymentOutcomeUnknownError],
      [{ status: 520 }, PaymentOutcomeUnknownError],
      [{ status: 502 }, PaymentOutcomeUnknownError],
      [{ status: 503 }, PaymentOutcomeUnknownError],
      [{ status: 504 }, PaymentTimeoutError],
      [{ code: 'ECONNREFUSED' }, PaymentUnavailableError],
      [{ code: 'ECONNRESET' }, PaymentOutcomeUnknownError],
      [{}, PaymentOutcomeUnknownError],
    ];
    for (const [given, cls] of cases) {
      payment.native.next = fakeLibraryError(given);
      const e = await testTool.rejectionOf(payment.create({ ...ORDER, idempotencyKey: 'k-1' }));
      assert.ok(e instanceof cls, `${JSON.stringify(given)}: ${String(e)}`);
      // The key of the call travels with its error.
      assert.equal(e.params['idempotencyKey'], 'k-1');
    }
  });

  test('[payment-t90] a call past callTimeoutMs fails as a timeout and aborts the signal', async () => {
    const payment = await opened(50);
    payment.native.gate = new Promise(() => undefined);
    const e = await testTool.rejectionOf(payment.create(ORDER));
    assert.ok(e instanceof PaymentTimeoutError);
    assert.match(String(e.params['idempotencyKey']), /^[0-9a-f-]{36}$/);
    assert.equal(payment.native.signals[0]?.aborted, true);
  });

  test('[payment-t91] a wrong name, native before open, ping and close', async () => {
    assert.equal(
      testTool.codeOf(() => FakePayment.named('Main').configure({}).attach()),
      'leyyo.payment.invalid-name',
    );
    const payment = FakePayment.create('later').configure({}).attach();
    assert.equal(
      testTool.codeOf(() => payment.native),
      'leyyo.payment.not-open',
    );
    await assert.rejects(payment.ping(), PaymentUnavailableError);
    await payment.connect();
    await payment.connect();
    const { native } = payment;
    await payment.ping();
    assert.equal(native.pings, 1);
    await payment.close();
    await payment.close();
    assert.equal(native.isClosed, true);
    await assert.rejects(payment.create(ORDER), PaymentUnavailableError);
  });

  test('[payment-t295] a connection broken after the request was sent is an unknown outcome', async () => {
    const payment = await opened();
    // The network code of the library error, or of its cause (`fetch failed` of undici).
    const broken = (code: string): Error =>
      Object.assign(new Error('fetch failed'), { cause: fakeLibraryError({ code }) });
    const cases: [string, PaymentErrorClass][] = [
      ['ECONNREFUSED', PaymentUnavailableError],
      ['ENOTFOUND', PaymentUnavailableError],
      ['EAI_AGAIN', PaymentUnavailableError],
      ['UND_ERR_CONNECT_TIMEOUT', PaymentUnavailableError],
      ['ECONNRESET', PaymentOutcomeUnknownError],
      ['EPIPE', PaymentOutcomeUnknownError],
      ['UND_ERR_SOCKET', PaymentOutcomeUnknownError],
    ];
    for (const [code, cls] of cases) {
      payment.native.next = broken(code);
      const e = await testTool.rejectionOf(payment.create({ ...ORDER, idempotencyKey: 'k-2' }));
      assert.ok(e instanceof cls, `${code}: ${String(e)}`);
      assert.equal(e.params['idempotencyKey'], 'k-2');
    }
    // An unknown outcome says nothing of the provider's health: the connection stays up.
    assert.equal(payment.native.wires.length, 0);
    await payment.create(ORDER);
    assert.equal(payment.native.wires.length, 1);
  });

  test('[payment-t296] a broken read is unavailable, never an unknown outcome', async () => {
    const payment = await opened();
    const reset = fakeLibraryError({ code: 'ECONNRESET' });
    assert.ok(payment.mapError(reset, 'get') instanceof PaymentUnavailableError);
    assert.ok(payment.mapError(reset, 'verify') instanceof PaymentUnavailableError);
    assert.ok(payment.mapError(reset, 'refund') instanceof PaymentOutcomeUnknownError);
  });

  test('[payment-t317] a change answered 500, 502 or 503 has an unknown outcome; a read keeps its class', async () => {
    const payment = await opened();
    for (const status of [500, 502, 503]) {
      payment.native.next = fakeLibraryError({ status });
      const e = await testTool.rejectionOf(payment.create({ ...ORDER, idempotencyKey: 'k-4' }));
      assert.ok(e instanceof PaymentOutcomeUnknownError, `${String(status)}: ${String(e)}`);
      // Reconciled by the key of the call, never a new one.
      assert.equal(e.params['idempotencyKey'], 'k-4');
      for (const op of ['checkout', 'capture', 'cancel', 'refund']) {
        assert.ok(
          payment.mapError(fakeLibraryError({ status }), op) instanceof PaymentOutcomeUnknownError,
        );
      }
    }
    // A read changed nothing: a 502 or 503 is the provider not reached, a 500 its own failure.
    assert.ok(
      payment.mapError(fakeLibraryError({ status: 502 }), 'get') instanceof PaymentUnavailableError,
    );
    assert.ok(
      payment.mapError(fakeLibraryError({ status: 503 }), 'ping') instanceof
        PaymentUnavailableError,
    );
    assert.ok(
      payment.mapError(fakeLibraryError({ status: 500 }), 'get') instanceof PaymentProviderError,
    );
    // An unknown outcome never marks the connection down: the next change goes out.
    await payment.create(ORDER);
    assert.equal(payment.native.wires.length, 1);
  });

  test('[payment-t297] a provider without idempotency keys gives no key with its errors', async () => {
    const payment = KeylessPayment.create('keyless').configure({ callTimeoutMs: 50 }).attach();
    await payment.connect();
    const cases: [Error, PaymentErrorClass][] = [
      [fakeLibraryError({ code: 'ECONNRESET' }), PaymentOutcomeUnknownError],
      [fakeLibraryError({ status: 429 }), PaymentQuotaError],
    ];
    for (const [error, cls] of cases) {
      payment.native.next = error;
      const e = await testTool.rejectionOf(payment.create({ ...ORDER, idempotencyKey: 'k-3' }));
      assert.ok(e instanceof cls, String(e));
      assert.equal(e.params['idempotencyKey'], undefined);
    }
    payment.native.gate = new Promise(() => undefined);
    const late = await testTool.rejectionOf(
      payment.checkout({ ...ORDER, returnUrl: 'https://velo.example/r' }),
    );
    assert.ok(late instanceof PaymentTimeoutError, String(late));
    assert.equal(late.params['idempotencyKey'], undefined);
  });

  test('[payment-t541] a declined payment answers a caller with no connection or driver, while the service reads them', async () => {
    const payment = await opened();
    payment.native.next = fakeLibraryError({ status: 402 });
    const e = await testTool.rejectionOf(payment.create({ ...ORDER, idempotencyKey: 'k-5' }));
    assert.ok(e instanceof PaymentDeclinedError, String(e));
    testMatch.like(e.params, { connection: 'main', driver: 'fake', op: 'create' });
    assert.ok(e.message.includes('main'), e.message);
    const json = e.toPublicJSON();
    // The key of the call stays: the caller repeats the call with it.
    assert.deepEqual(json.params, { op: 'create', idempotencyKey: 'k-5' });
    assert.equal(json.message, 'Payment connection had the payment declined (create)');
    assert.equal(errorTexts.localize(e), json.message);
  });

  test('[payment-t542] every error class of the package keeps the connection and the driver out of an answer', () => {
    const kept = {
      op: 'refund',
      field: 'currency',
      reason: 'insufficient_funds',
      currency: 'EUR',
      paymentCurrency: 'USD',
    };
    const params = { connection: 'main', driver: 'fake', ...kept };
    for (const cls of [
      PaymentAuthenticationError,
      PaymentConflictError,
      PaymentCurrencyMismatchError,
      PaymentDeclinedError,
      PaymentInvalidError,
      PaymentNotFoundError,
      PaymentOutcomeUnknownError,
      PaymentProviderError,
      PaymentQuotaError,
      PaymentRejectedError,
      PaymentSignatureError,
      PaymentTimeoutError,
      PaymentUnavailableError,
      PaymentUnsupportedError,
    ]) {
      const error = new cls(params);
      const json = error.toPublicJSON();
      assert.deepEqual(json.params, kept, cls.name);
      assert.ok(!json.message.includes('main') && !json.message.includes('fake'), json.message);
      assert.equal(error.params['driver'], 'fake', cls.name);
    }
  });
});

describe('a repeat after the provider forgot the key', () => {
  test('[payment-t617] a call first tried longer ago than the provider keeps its key is not sent', async () => {
    const payment = await opened();
    Object.assign(payment, { keyLifetimesMs: { create: 3_600_000 } });
    const ago = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
    const own = { ...ORDER, idempotencyKey: 'k-1' };
    const e = await testTool.rejectionOf(payment.create({ ...own, firstTriedAt: ago(60) }));
    assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
    testMatch.like(e.params, { reason: 'key-expired', op: 'create', idempotencyKey: 'k-1' });
    for (const request of [
      { ...ORDER, firstTriedAt: ago(1) },
      { ...own, firstTriedAt: new Date(Number.NaN) },
    ]) {
      const wrong = await testTool.rejectionOf(payment.create(request));
      assert.ok(wrong instanceof PaymentInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'first-tried-at');
    }
    assert.equal(payment.native.wires.length, 0);
    await payment.create({ ...own, firstTriedAt: ago(30) });
    assert.equal(payment.native.wires.length, 1);
    // No time is known for this one: the provider keeps the key, or the driver looks it up.
    Object.assign(payment, { keyLifetimesMs: {} });
    await payment.create({ ...own, idempotencyKey: 'k-2', firstTriedAt: ago(1_000_000) });
    assert.equal(payment.native.wires.length, 2);
  });

  test('[payment-t624] a first try in the future is refused, and always as expired where the provider has no keys', async () => {
    const connection = await opened();
    const create = (firstTriedAt: Date): Promise<unknown> =>
      connection.create({ ...ORDER, idempotencyKey: 'k-1', firstTriedAt });
    const inMin = (minutes: number): Date => new Date(Date.now() + minutes * 60_000);
    for (const lifetime of [3_600_000, undefined]) {
      Object.assign(connection, { keyLifetimesMs: { create: lifetime } });
      const wrong = await testTool.rejectionOf(create(inMin(2)));
      assert.ok(wrong instanceof PaymentInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'first-tried-at');
    }
    // Without keys at the provider every told repeat is refused, whatever its clock says.
    Object.assign(connection, { keyLifetimesMs: { create: 0 } });
    for (const minutes of [-1, 0, 0.5, 2, 60]) {
      const e = await testTool.rejectionOf(create(inMin(minutes)));
      assert.ok(e instanceof PaymentOutcomeUnknownError, String(e));
      assert.equal(e.params['reason'], 'key-expired');
    }
    assert.equal(connection.native.wires.length, 0);
    // The clocks of two machines differ a little.
    Object.assign(connection, { keyLifetimesMs: { create: 3_600_000 } });
    await create(inMin(0.5));
    assert.equal(connection.native.wires.length, 1);
  });
});
