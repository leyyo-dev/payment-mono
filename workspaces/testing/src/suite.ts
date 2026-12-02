import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentFeatureItems,
  PaymentInvalidError,
  PaymentNotFoundError,
  PaymentOutcomeUnknownError,
  PaymentProviderError,
  PaymentQuotaError,
  PaymentRefundStatusItems,
  PaymentRejectedError,
  PaymentSignatureError,
  PaymentStatusItems,
  PaymentTimeoutError,
  PaymentUnavailableError,
  PaymentUnsupportedError,
  type Payment,
  type PaymentBase,
  type PaymentCheckoutRequest,
  type PaymentCustomer,
  type PaymentErrorClass,
  type PaymentFeature,
  type PaymentNotification,
} from '@leyyo/payment';

/** A failure the suite asks a driver to fake, by the error class it must come out as. */
export type PaymentSuiteFailure =
  | 'unavailable'
  | 'authentication'
  | 'quota'
  | 'timeout'
  | 'declined'
  | 'rejected'
  | 'conflict'
  | 'not-found'
  | 'provider';

/**
 * A field of the suite's full request that a driver refuses because its provider cannot take it
 * (an API without metadata refuses `metadata`, one without a cancel page `cancel-url`).
 */
export type PaymentSuiteRefusal =
  | 'description'
  | 'customer'
  | 'items'
  | 'cancel-url'
  | 'metadata'
  | 'locale'
  | 'expires-at'
  | 'reason';

/** A connected payment connection for the suite, with what the suite may do with it. */
export interface PaymentSuiteTarget {
  /** The connection, open. The suite closes it at the end. */
  readonly payment: PaymentBase;
  /** The currency of the suite's payments; `EUR` when missing. */
  readonly currency?: string;
  /** The amount of the suite's payments, in minor units; 1050 when missing. */
  readonly amount?: number;
  /** A token of a payment method the driver's fake or sandbox takes, for `create`. */
  readonly paymentMethod?: string;
  /** The customer of the suite's requests, for a provider that needs one. */
  readonly customer?: PaymentCustomer;
  /**
   * The id of a payment the fake knows, for `get`, `capture`, `cancel` and `refund` when the
   * driver cannot `create` (they use the id `create` answers otherwise).
   */
  readonly paymentId?: string;
  /**
   * Makes the next call fail with the error the driver's library gives for `failure`; it answers
   * `false` for a failure the driver cannot fake, which the suite then skips. Leave it out when
   * the driver can fake none, and the error tests are skipped.
   */
  readonly failNext?: (failure: PaymentSuiteFailure) => boolean | undefined;
  /**
   * How many calls the driver made to its provider so far; leave it out when the server cannot
   * tell, and the suite only checks the error of an invalid request.
   */
  readonly calls?: () => number;
  /**
   * The fields of the suite's full request the driver refuses with `PaymentInvalidError` before
   * the call, as its provider cannot take them: the full request leaves them out, and the suite
   * checks that each one is refused with its `field`. None when missing.
   */
  readonly refuses?: readonly PaymentSuiteRefusal[];
  /**
   * Makes the references of the suite's orders, for a provider that takes only some characters
   * (PayTR: letters and digits); `R-<time>` when missing.
   */
  readonly reference?: () => string;
  /**
   * Whether the driver needs the amount of every capture and refund (Adyen): the suite then gives
   * the rest of a payment as an amount instead of leaving it out.
   */
  readonly explicitAmounts?: boolean;
  /** A notification the driver verifies, signed as its provider signs, for `verify`. */
  readonly notification?: () => PaymentNotification;
  /** The same notification changed so it no longer verifies; its body with a space added when missing. */
  readonly tampered?: () => PaymentNotification;
  /** Removes what the suite left behind, after the connection was closed. */
  readonly dispose?: () => Promise<void>;
}

/** Opens a connection for the suite. */
export type PaymentSuiteFactory = () => Promise<PaymentSuiteTarget>;

/** The error class each failure must come out as. */
const FAILURES: readonly (readonly [PaymentSuiteFailure, PaymentErrorClass])[] = [
  ['authentication', PaymentAuthenticationError],
  ['quota', PaymentQuotaError],
  ['timeout', PaymentTimeoutError],
  ['declined', PaymentDeclinedError],
  ['rejected', PaymentRejectedError],
  ['conflict', PaymentConflictError],
  ['not-found', PaymentNotFoundError],
  ['provider', PaymentProviderError],
  ['unavailable', PaymentUnavailableError],
];

/** The default customer: made-up data of the `.example` domain. */
const CUSTOMER: PaymentCustomer = {
  id: 'C-1',
  email: 'rider@velo.example',
  name: 'Deniz Rider',
};

/** An hour from now. */
const HOUR_MS = 60 * 60 * 1000;

/**
 * The behaviour every payment driver must have: `paymentSuite(3, async () => ({ payment, ... }))`.
 * It runs every operation the driver lists in `features` with every field it takes; refuses an
 * invalid request before the driver; refuses the operations the driver lacks; maps the library's
 * errors (with `failNext`); verifies a notification (also with its body as a plain `Uint8Array`)
 * and refuses a tampered one; and fails an
 * operation after `close`.
 */
export function paymentSuite(_file: number, create: PaymentSuiteFactory): void {
  let target: PaymentSuiteTarget | undefined;

  /** The target, once `beforeAll` opened it. */
  const opened = (): PaymentSuiteTarget => {
    assert.ok(target !== undefined, 'the factory of paymentSuite gave no connection');
    return target;
  };

  const refused = (): readonly PaymentSuiteRefusal[] => opened().refuses ?? [];
  const has = (feature: PaymentFeature): boolean => opened().payment.supports(feature);
  const currency = (): string => opened().currency ?? 'EUR';
  const value = (): number => opened().amount ?? 1050;

  /** The full request: every field, the refused ones left out. */
  const request = (extra: Partial<PaymentCheckoutRequest> = {}): PaymentCheckoutRequest => {
    const total = value();
    const all: PaymentCheckoutRequest = {
      amount: { value: total, currency: currency() },
      reference: opened().reference?.() ?? `R-${String(Date.now())}`,
      description: 'Bike rental, one day',
      customer: opened().customer ?? CUSTOMER,
      items: [
        { id: 'bike', name: 'City bike', quantity: 2, unitAmount: Math.floor(total / 4) },
        {
          id: 'helmet',
          name: 'Helmet',
          quantity: 1,
          unitAmount: total - 2 * Math.floor(total / 4),
        },
      ],
      returnUrl: 'https://velo.example/payments/return',
      cancelUrl: 'https://velo.example/payments/cancel',
      metadata: { channel: 'web' },
      locale: 'en',
      expiresAt: new Date(Date.now() + HOUR_MS),
    };
    const keys: Readonly<Record<PaymentSuiteRefusal, keyof PaymentCheckoutRequest | undefined>> = {
      description: 'description',
      customer: 'customer',
      items: 'items',
      'cancel-url': 'cancelUrl',
      metadata: 'metadata',
      locale: 'locale',
      'expires-at': 'expiresAt',
      reason: undefined,
    };
    const kept = Object.fromEntries(
      Object.entries(all).filter(([key]) => refused().every((field) => keys[field] !== key)),
    ) as unknown as PaymentCheckoutRequest;
    return { ...kept, ...extra };
  };

  /** A payment to work on: made with `create`, or the target's. */
  const paymentOf = async (capture: 'automatic' | 'manual'): Promise<string> => {
    const { payment, paymentMethod, paymentId } = opened();
    if (!has('create')) {
      assert.ok(paymentId !== undefined, 'a driver without create gives a paymentId');
      return paymentId;
    }
    const made = await payment.create({
      ...request(),
      capture: has('capture') ? capture : 'automatic',
      ...(paymentMethod === undefined ? {} : { paymentMethod }),
    });
    return made.id;
  };

  const assertPayment = (payment: Payment): void => {
    assert.equal(typeof payment.id, 'string');
    assert.notEqual(payment.id, '');
    assert.ok(PaymentStatusItems.includes(payment.status), payment.status);
    assert.equal(typeof payment.providerStatus, 'string');
    assert.equal(payment.amount.currency, currency());
  };

  beforeAll(async () => {
    target = await create();
  });

  afterAll(async () => {
    if (target === undefined) {
      return;
    }
    await target.payment.close();
    await target.dispose?.();
  });

  describe(`operations`, () => {
    test(`[payment-t72] creates a payment with every field`, async (context) => {
      if (!has('create')) {
        context.skip();
      }
      const { payment, paymentMethod } = opened();
      const made = await payment.create({
        ...request(),
        ...(paymentMethod === undefined ? {} : { paymentMethod }),
      });
      assertPayment(made);
      assert.equal(made.amount.value, value());
    });

    test(`[payment-t73] opens a hosted checkout`, async (context) => {
      if (!has('checkout')) {
        context.skip();
      }
      const checkout = await opened().payment.checkout(request());
      assert.notEqual(checkout.id, '');
      assert.ok(/^https?:\/\//.test(checkout.url), checkout.url);
    });

    test(`[payment-t74] reads a payment`, async (context) => {
      if (!has('get')) {
        context.skip();
      }
      const id = await paymentOf('automatic');
      const read = await opened().payment.get(id);
      assertPayment(read);
      assert.equal(read.id, id);
    });

    test(`[payment-t75] captures an authorized payment, in part when it can`, async (context) => {
      if (!has('capture')) {
        context.skip();
      }
      const { payment } = opened();
      const id = await paymentOf('manual');
      const amount = { value: value() - 50, currency: currency() };
      const captured = await payment.capture({
        paymentId: id,
        ...(has('partial-capture') ? { amount } : {}),
      });
      assertPayment(captured);
    });

    test(`[payment-t76] cancels a payment`, async (context) => {
      if (!has('cancel')) {
        context.skip();
      }
      const id = await paymentOf('manual');
      assertPayment(await opened().payment.cancel({ paymentId: id }));
    });

    test(`[payment-t77] refunds a payment, in part and then the rest`, async (context) => {
      if (!has('refund')) {
        context.skip();
      }
      const { payment } = opened();
      const id = await paymentOf('automatic');
      const rest =
        opened().explicitAmounts === true
          ? { value: value() - 100, currency: currency() }
          : undefined;
      const refunds = has('partial-refund')
        ? [{ value: 100, currency: currency() }, rest]
        : [
            opened().explicitAmounts === true
              ? { value: value(), currency: currency() }
              : undefined,
          ];
      for (const amount of refunds) {
        const refund = await payment.refund({
          paymentId: id,
          ...(amount === undefined ? {} : { amount }),
          ...(refused().includes('reason') ? {} : { reason: 'requested by the customer' }),
        });
        assert.notEqual(refund.id, '');
        assert.ok(PaymentRefundStatusItems.includes(refund.status), refund.status);
        assert.equal(refund.amount.currency, currency());
      }
    });

    test(`[payment-t78] refuses the fields its provider cannot take, before the call`, async () => {
      const { payment, calls } = opened();
      const before = calls?.();
      const extra: Readonly<Record<PaymentSuiteRefusal, Partial<PaymentCheckoutRequest>>> = {
        description: { description: 'Bike rental, one day' },
        customer: { customer: CUSTOMER },
        items: { items: [{ name: 'City bike', quantity: 1, unitAmount: value() }] },
        'cancel-url': { cancelUrl: 'https://velo.example/payments/cancel' },
        metadata: { metadata: { channel: 'web' } },
        locale: { locale: 'en' },
        'expires-at': { expiresAt: new Date(Date.now() + HOUR_MS) },
        reason: {},
      };
      for (const field of refused()) {
        if (field === 'reason') {
          if (has('refund')) {
            const e = await testTool.rejectionOf(
              payment.refund({ paymentId: opened().paymentId ?? 'pay-1', reason: 'x' }),
            );
            assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
            assert.equal(e.params['field'], field);
          }
          continue;
        }
        const op = has('checkout') ? 'checkout' : 'create';
        const sending =
          op === 'checkout'
            ? payment.checkout(request(extra[field]))
            : payment.create(request(extra[field]));
        const e = await testTool.rejectionOf(sending);
        assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
        assert.equal(e.params['field'], field);
      }
      assert.equal(calls?.(), before);
    });
  });

  describe(`invalid requests`, () => {
    test(`[payment-t79] refuses an invalid request before the driver`, async () => {
      const { payment, calls } = opened();
      const before = calls?.();
      const op = has('checkout') ? 'checkout' : has('create') ? 'create' : undefined;
      if (op !== undefined) {
        const cases: readonly (readonly [string, PaymentCheckoutRequest])[] = [
          ['amount', request({ amount: { value: 0, currency: currency() } })],
          ['amount', request({ amount: { value: 10.5, currency: currency() } })],
          ['currency', request({ amount: { value: value(), currency: 'XQQ' } })],
          ['currency', request({ amount: { value: value(), currency: 'eur' } })],
          ['reference', request({ reference: '' })],
          ['reference', request({ reference: 'a\nb' })],
          ['return-url', request({ returnUrl: 'ftp://velo.example/return' })],
          ['return-url', request({ returnUrl: 'http://velo.example/return' })],
          ['items', request({ items: [{ name: 'Bike', quantity: 1, unitAmount: 1 }] })],
          ['metadata', request({ metadata: { 'bad key': 'x' } })],
          ['idempotency-key', request({ idempotencyKey: 'a b' })],
          ['customer', request({ customer: { email: 'not-an-address' } })],
          ['capture', request({ capture: 'later' as 'manual' })],
        ];
        for (const [field, invalid] of cases) {
          const sending = op === 'checkout' ? payment.checkout(invalid) : payment.create(invalid);
          const e = await testTool.rejectionOf(sending);
          assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
          assert.equal(e.params['field'], field);
        }
      }
      for (const id of ['', '../admin', 'pay 1', 'a?b']) {
        const e = await testTool.rejectionOf(payment.cancel({ paymentId: id }));
        assert.ok(
          e instanceof PaymentInvalidError || e instanceof PaymentUnsupportedError,
          String(e),
        );
      }
      assert.equal(calls?.(), before);
    });

    test(`[payment-t80] refuses what the driver lacks, before the call`, async () => {
      const { payment, calls } = opened();
      const before = calls?.();
      const id = opened().paymentId ?? 'pay-1';
      const missing = PaymentFeatureItems.filter((f) => !has(f));
      for (const feature of missing) {
        const amount = { value: 100, currency: currency() };
        const running: Partial<Record<PaymentFeature, () => Promise<unknown>>> = {
          create: () => payment.create(request()),
          checkout: () => payment.checkout(request()),
          get: () => payment.get(id),
          capture: () => payment.capture({ paymentId: id }),
          'partial-capture': () => payment.capture({ paymentId: id, amount }),
          cancel: () => payment.cancel({ paymentId: id }),
          refund: () => payment.refund({ paymentId: id }),
          'partial-refund': () => payment.refund({ paymentId: id, amount }),
          verify: () => payment.verify({ headers: {}, body: '{}' }),
        };
        const run = running[feature];
        if (run === undefined || (feature === 'partial-capture' && !has('capture'))) {
          continue;
        }
        if (feature === 'partial-refund' && !has('refund')) {
          continue;
        }
        const e = await testTool.rejectionOf(run());
        assert.ok(e instanceof PaymentUnsupportedError, `${feature}: ${String(e)}`);
      }
      assert.equal(calls?.(), before);
    });
  });

  describe(`errors`, () => {
    test(`[payment-t81] every failure of the library comes out as its class`, async () => {
      const { payment, failNext } = opened();
      // A driver that cannot fake its failures leaves them to its own tests.
      const failures = failNext === undefined ? [] : FAILURES;
      for (const [failure, cls] of failures) {
        if (failNext?.(failure) === false) {
          continue;
        }
        const id = opened().paymentId ?? 'pay-1';
        const running = has('get')
          ? payment.get(id)
          : has('checkout')
            ? payment.checkout(request())
            : payment.create(request());
        const e = await testTool.rejectionOf(running);
        // A change the provider failed on its side (500, 502, 503) may have been made: its
        // outcome is unknown; a read keeps the class.
        const isUnknown =
          !has('get') &&
          (failure === 'provider' || failure === 'unavailable') &&
          e instanceof PaymentOutcomeUnknownError;
        assert.ok(e instanceof cls || isUnknown, `${failure}: ${String(e)}`);
      }
      assert.equal(payment.isConnected, true);
    });
  });

  describe(`notifications`, () => {
    test(`[payment-t82] verifies a notification and refuses a tampered one`, async (context) => {
      const { payment, notification, tampered } = opened();
      if (!has('verify') || notification === undefined) {
        context.skip();
        return;
      }
      const events = await payment.verify(notification());
      assert.ok(events.length >= 1);
      for (const event of events) {
        assert.equal(typeof event.type, 'string');
        if (event.status !== undefined) {
          assert.ok(PaymentStatusItems.includes(event.status), event.status);
        }
      }
      const changed =
        tampered?.() ??
        ((): PaymentNotification => {
          const valid = notification();
          return { ...valid, body: `${String(valid.body)} ` };
        })();
      await assert.rejects(payment.verify(changed), PaymentSignatureError);
      const { body } = notification();
      await assert.rejects(payment.verify({ body, headers: {} }), PaymentSignatureError);
    });

    test(`[payment-t306] verifies a body given as a plain Uint8Array, not a Buffer`, async (context) => {
      const { payment, notification } = opened();
      if (!has('verify') || notification === undefined) {
        context.skip();
        return;
      }
      const valid = notification();
      const bytes =
        typeof valid.body === 'string'
          ? new TextEncoder().encode(valid.body)
          : Uint8Array.from(valid.body);
      assert.equal(Buffer.isBuffer(bytes), false);
      const events = await payment.verify({ ...valid, body: bytes });
      for (const event of events) {
        assert.equal(typeof event.type, 'string');
      }
    });
  });

  describe(`closed`, () => {
    test(`[payment-t83] an operation after close fails as unavailable`, async () => {
      const { payment } = opened();
      await payment.close();
      assert.equal(payment.isConnected, false);
      const id = opened().paymentId ?? 'pay-1';
      const running = has('get')
        ? payment.get(id)
        : has('checkout')
          ? payment.checkout(request())
          : payment.create(request());
      await assert.rejects(running, PaymentUnavailableError);
    });
  });
}
