import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import {
  PaymentAuthenticationError,
  PaymentConflictError,
  PaymentDeclinedError,
  PaymentDisputeStatusItems,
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
  type PaymentDisputeAction,
  type PaymentErrorClass,
  type PaymentFeature,
  type PaymentNotification,
  type PaymentSavedMethod,
  type PaymentAmount,
  type PaymentSplit,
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
   * The requests the server got so far, each as one text (path, headers and body): the suite looks
   * for the idempotency key in them. Leave it out when the server cannot tell; a driver whose
   * provider takes no key (`idempotentOperations`) needs none.
   */
  readonly sent?: () => readonly string[];
  /**
   * The fields of the suite's full request the driver refuses with `PaymentInvalidError` before
   * the call, as its provider cannot take them: the full request leaves them out, and the suite
   * checks that each one is refused with its `field`. None when missing.
   */
  readonly refuses?: readonly PaymentSuiteRefusal[];
  /**
   * The fields only `create` refuses, while `checkout` takes them (Square keeps metadata on the
   * order of a payment link, not on a payment): `create` leaves them out, and the suite checks that
   * `create` refuses each one. None when missing.
   */
  readonly createRefuses?: readonly PaymentSuiteRefusal[];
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
  /**
   * The id of a dispute the fake knows that still takes an answer, for `getDispute` and
   * `answerDispute`; their tests are skipped without it.
   */
  readonly disputeId?: string;
  /**
   * The answers to a dispute the driver gives; both when missing. A driver whose provider takes
   * no text evidence leaves `contest` out, and the suite checks that it is refused (`action`).
   */
  readonly disputeActions?: readonly PaymentDisputeAction[];
  /** A signed notification of a dispute; its event has `disputeId` and `disputeStatus`. */
  readonly disputeNotification?: () => PaymentNotification;
  /** A token the fake takes for `saveMethod`; `paymentMethod` when missing. */
  readonly methodToken?: string;
  /**
   * The id the saved methods are listed under, for a driver with `saved-methods` and without
   * `saved-customers` (PayPal: the merchant's own customer id).
   */
  readonly methodOwner?: string;
  /**
   * Whether `saveMethod` and `deleteMethod` take `methodOwner` as their `customerId`, for a
   * driver without `saved-customers` whose provider keeps methods under the merchant's own id of
   * the customer (Adyen's `shopperReference`).
   */
  readonly methodOwnerOnSave?: boolean;
  /**
   * What `create` takes to pay with a saved method when it is not the method's id: Mercado Pago
   * pays with a new token its card form makes from the saved card and the security code.
   */
  readonly savedPaymentMethod?: (saved: PaymentSavedMethod) => string;
  /**
   * The ids of sellers the driver's provider shares a payment among, for a driver with `splits`:
   * one, or several when the provider takes several in one payment.
   */
  readonly sellers?: readonly string[];
  /** A share the fake holds until it is released, for a driver with `release-split`. */
  readonly heldSplit?: { readonly paymentId: string; readonly seller: string };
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
 * and refuses a tampered one; reads and answers a dispute (`disputeId`) and reads its notification
 * (`disputeNotification`); keeps a customer and a saved payment method and pays with it; and
 * fails an operation after `close`.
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
  const request = (
    extra: Partial<PaymentCheckoutRequest> = {},
    op: 'create' | 'checkout' = 'checkout',
  ): PaymentCheckoutRequest => {
    const left = op === 'create' ? [...refused(), ...(opened().createRefuses ?? [])] : refused();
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
      Object.entries(all).filter(([key]) => left.every((field) => keys[field] !== key)),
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
      ...request({}, 'create'),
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
    // Only a change the provider answers without the payment has no amount.
    if (payment.amount !== undefined) {
      assert.equal(payment.amount.currency, currency());
    }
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
        ...request({}, 'create'),
        ...(paymentMethod === undefined ? {} : { paymentMethod }),
      });
      assertPayment(made);
      assert.equal(made.amount?.value, value());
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
        if (refund.amount !== undefined) {
          assert.equal(refund.amount.currency, currency());
        }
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
            : payment.create(request(extra[field], 'create'));
        const e = await testTool.rejectionOf(sending);
        assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
        assert.equal(e.params['field'], field);
      }
      for (const field of has('create') ? (opened().createRefuses ?? []) : []) {
        const { paymentMethod } = opened();
        const e = await testTool.rejectionOf(
          payment.create({
            ...request(extra[field], 'create'),
            ...(paymentMethod === undefined ? {} : { paymentMethod }),
          }),
        );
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
          create: () => payment.create(request({}, 'create')),
          checkout: () => payment.checkout(request()),
          get: () => payment.get(id),
          capture: () => payment.capture({ paymentId: id }),
          'partial-capture': () => payment.capture({ paymentId: id, amount }),
          cancel: () => payment.cancel({ paymentId: id }),
          refund: () => payment.refund({ paymentId: id }),
          'partial-refund': () => payment.refund({ paymentId: id, amount }),
          verify: () => payment.verify({ headers: {}, body: '{}' }),
          'get-dispute': () => payment.getDispute('dp-1'),
          'answer-dispute': () => payment.answerDispute({ disputeId: 'dp-1', action: 'accept' }),
          'saved-customers': () => payment.saveCustomer({ customer: CUSTOMER }),
          'saved-methods': () => payment.listMethods('cus-1'),
          splits: () => {
            const splits = [
              { seller: 'S-1', amount: { value: value() - 50, currency: currency() } },
              { seller: 'S-2', amount: { value: 50, currency: currency() } },
            ];
            return has('checkout')
              ? payment.checkout(request({ splits }))
              : payment.create(request({ splits }, 'create'));
          },
          'release-split': () => payment.releaseSplit({ paymentId: id, seller: 'S-1' }),
          'hold-split': () => payment.holdSplit({ paymentId: id, seller: 'S-1' }),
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

  describe(`splits`, () => {
    /** An order without lines: a provider that shares by its lines takes none beside the splits. */
    const shared = (
      splits: readonly PaymentSplit[],
      op: 'create' | 'checkout',
    ): PaymentCheckoutRequest => request({ items: undefined, splits }, op);

    test(`[payment-t494] shares a payment among its sellers`, async (context) => {
      const { payment, paymentMethod, sellers } = opened();
      if (!has('splits') || sellers === undefined) {
        context.skip();
        return;
      }
      const each = Math.floor(value() / sellers.length);
      const splits = sellers.map((seller, i) => ({
        seller,
        // The first share takes the rest of the division.
        amount: {
          value: each - 10 + (i === 0 ? value() - each * sellers.length : 0),
          currency: currency(),
        },
        fee: { value: 10, currency: currency() },
      }));
      if (has('checkout')) {
        assert.notEqual((await payment.checkout(shared(splits, 'checkout'))).id, '');
      }
      if (has('create')) {
        const made = await payment.create({
          ...shared(splits, 'create'),
          ...(paymentMethod === undefined ? {} : { paymentMethod }),
        });
        assertPayment(made);
        assert.equal(made.amount?.value, value());
      }
    });

    test(`[payment-t495] refuses wrong splits before the call`, async () => {
      const { payment, calls } = opened();
      const before = calls?.();
      const money = (amount: number, code = currency()): PaymentAmount => ({
        value: amount,
        currency: code,
      });
      const seller = opened().sellers?.[0] ?? 'S-1';
      const whole = money(value());
      const cases: readonly (readonly PaymentSplit[])[] = [
        [],
        // Below and above the amount, the fee counted.
        [{ seller, amount: money(value() - 1) }],
        [{ seller, amount: whole, fee: money(1) }],
        // A seller twice, without an id, with a control character.
        [
          { seller, amount: money(value() - 50) },
          { seller, amount: money(50) },
        ],
        [{ seller: ' ', amount: whole }],
        [{ seller: 'a\nb', amount: whole }],
        // Another currency, no money, a fraction, no fee at all.
        [{ seller, amount: money(value(), currency() === 'USD' ? 'EUR' : 'USD') }],
        [{ seller, amount: money(0), fee: whole }],
        [{ seller, amount: money(value() - 0.5), fee: money(0.5) }],
        [{ seller, amount: whole, fee: money(0) }],
        [{ seller, amount: whole, reference: '' }],
        [null as unknown as PaymentSplit],
      ];
      const op = has('checkout') ? 'checkout' : has('create') ? 'create' : undefined;
      for (const [index, splits] of op === undefined ? [] : cases.entries()) {
        const order = shared(splits, op ?? 'checkout');
        const e = await testTool.rejectionOf(
          op === 'checkout' ? payment.checkout(order) : payment.create(order),
        );
        assert.ok(e instanceof PaymentInvalidError, `case ${String(index)}: ${String(e)}`);
        assert.equal(e.params['field'], 'splits', `case ${String(index)}`);
      }
      if (has('refund')) {
        // The splits of a refund divide its amount.
        const e = await testTool.rejectionOf(
          payment.refund({
            paymentId: opened().paymentId ?? 'pay-1',
            splits: [{ seller, amount: whole }],
          }),
        );
        assert.ok(e instanceof PaymentInvalidError, String(e));
        assert.equal(e.params['field'], 'amount');
      }
      assert.equal(calls?.(), before);
    });

    test(`[payment-t496] releases a held share, and none of an unknown seller`, async (context) => {
      const { payment, heldSplit } = opened();
      if (!has('release-split') || heldSplit === undefined) {
        context.skip();
        return;
      }
      await payment.releaseSplit(heldSplit);
      const unknown = await testTool.rejectionOf(
        payment.releaseSplit({ ...heldSplit, seller: '404' }),
      );
      assert.ok(unknown instanceof PaymentInvalidError, String(unknown));
      assert.equal(unknown.params['field'], 'seller');
      const wrong = await testTool.rejectionOf(payment.releaseSplit({ ...heldSplit, seller: '' }));
      assert.ok(wrong instanceof PaymentInvalidError, String(wrong));
      assert.equal(wrong.params['field'], 'seller');
    });

    test(`[payment-t538] holds a released share again, and none of an unknown seller`, async (context) => {
      const { payment, heldSplit } = opened();
      if (!has('hold-split') || heldSplit === undefined) {
        context.skip();
        return;
      }
      await payment.releaseSplit(heldSplit);
      await payment.holdSplit(heldSplit);
      await payment.releaseSplit(heldSplit);
      const unknown = await testTool.rejectionOf(
        payment.holdSplit({ ...heldSplit, seller: '404' }),
      );
      assert.ok(unknown instanceof PaymentInvalidError, String(unknown));
      assert.equal(unknown.params['field'], 'seller');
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
            : payment.create(request({}, 'create'));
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

    test(`[payment-t568] a change the provider may have made fails with an unknown outcome, never as failed or unavailable`, async (context) => {
      const { payment, failNext, paymentMethod } = opened();
      if (failNext === undefined) {
        context.skip();
        return;
      }
      const cases = [
        ['provider', PaymentOutcomeUnknownError],
        ['unavailable', PaymentOutcomeUnknownError],
        ['timeout', PaymentTimeoutError],
      ] as const;
      for (const [failure, cls] of cases) {
        if (failNext(failure) === false) {
          continue;
        }
        const running = has('checkout')
          ? payment.checkout(request())
          : payment.create({
              ...request({}, 'create'),
              ...(paymentMethod === undefined ? {} : { paymentMethod }),
            });
        const e = await testTool.rejectionOf(running);
        assert.ok(e instanceof cls, `${failure}: ${String(e)}`);
      }
    });
  });

  describe(`idempotency`, () => {
    test(`[payment-t569] a call again with the same key sends the same key, and another call another one`, async (context) => {
      const { payment, sent, paymentMethod } = opened();
      const ops = (['create', 'checkout'] as const).filter(
        (op) => has(op) && payment.idempotentOperations.includes(op),
      );
      if (sent === undefined || ops.length === 0) {
        context.skip();
        return;
      }
      for (const op of ops) {
        // Letters and digits only, at most 32: a key every provider takes as it is.
        const key = `suite${op}${String(Date.now())}`;
        const order = {
          ...request({}, op),
          ...(op === 'create' && paymentMethod !== undefined ? { paymentMethod } : {}),
        };
        /** How many requests of one call carry the key. */
        const run = async (idempotencyKey?: string): Promise<number> => {
          const before = sent().length;
          const given = { ...order, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) };
          await (op === 'checkout' ? payment.checkout(given) : payment.create(given));
          return sent()
            .slice(before)
            .filter((r) => r.includes(key)).length;
        };
        const first = await run(key);
        assert.ok(first >= 1, `${op}: the key never reached the server`);
        assert.equal(await run(key), first, `${op}: the second call has another key`);
        assert.equal(await run(), 0, `${op}: a call without a key took the one of another call`);
      }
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

  describe(`disputes`, () => {
    test(`[payment-t378] reads a dispute`, async (context) => {
      const { payment, disputeId } = opened();
      if (!has('get-dispute') || disputeId === undefined) {
        context.skip();
        return;
      }
      const dispute = await payment.getDispute(disputeId);
      assert.equal(dispute.id, disputeId);
      assert.ok(PaymentDisputeStatusItems.includes(dispute.status), dispute.status);
      assert.equal(typeof dispute.providerStatus, 'string');
      if (dispute.respondBy !== undefined) {
        assert.ok(!Number.isNaN(dispute.respondBy.getTime()));
      }
    });

    test(`[payment-t379] refuses a wrong answer to a dispute before the call, then answers it`, async (context) => {
      const { payment, disputeId, calls } = opened();
      if (!has('answer-dispute') || disputeId === undefined) {
        context.skip();
        return;
      }
      const actions = opened().disputeActions ?? ['accept', 'contest'];
      const before = calls?.();
      const cases: readonly (readonly [string, Parameters<typeof payment.answerDispute>[0]])[] = [
        ['dispute-id', { disputeId: 'a b', action: 'accept' }],
        ['action', { disputeId, action: 'ignore' as 'accept' }],
        ['evidence', { disputeId, action: 'contest' }],
        ['evidence', { disputeId, action: 'contest', evidence: ' ' }],
        ['evidence', { disputeId, action: 'accept', evidence: 'The bike was returned late.' }],
        ['idempotency-key', { disputeId, action: 'accept', idempotencyKey: 'a b' }],
        ...(actions.includes('contest')
          ? []
          : [
              [
                'action',
                { disputeId, action: 'contest', evidence: 'The bike was returned late.' },
              ] as const,
            ]),
      ];
      for (const [field, invalid] of cases) {
        const e = await testTool.rejectionOf(payment.answerDispute(invalid));
        assert.ok(e instanceof PaymentInvalidError, `${field}: ${String(e)}`);
        assert.equal(e.params['field'], field);
      }
      assert.equal(calls?.(), before);
      const answered = await payment.answerDispute(
        actions.includes('contest')
          ? {
              disputeId,
              action: 'contest',
              evidence: 'The bike was handed over on the day; the signed form is attached.',
            }
          : { disputeId, action: 'accept' },
      );
      assert.equal(answered.id, disputeId);
      assert.ok(PaymentDisputeStatusItems.includes(answered.status), answered.status);
    });

    test(`[payment-t380] a verified notification of a dispute names it and where it stands`, async (context) => {
      const { payment, disputeNotification } = opened();
      if (!has('verify') || disputeNotification === undefined) {
        context.skip();
        return;
      }
      const events = await payment.verify(disputeNotification());
      const event = events.find((i) => i.disputeId !== undefined);
      assert.ok(event !== undefined, 'no event of a dispute');
      assert.notEqual(event.disputeId, '');
      assert.ok(
        event.disputeStatus !== undefined &&
          PaymentDisputeStatusItems.includes(event.disputeStatus),
        String(event.disputeStatus),
      );
      // The payment is not told to have changed by a dispute.
      assert.equal(event.status, undefined);
    });
  });

  describe(`saved customers and methods`, () => {
    test(`[payment-t381] keeps a customer at the provider and deletes it`, async (context) => {
      if (!has('saved-customers')) {
        context.skip();
      }
      const { payment, calls } = opened();
      const before = calls?.();
      const e = await testTool.rejectionOf(
        payment.saveCustomer({ customer: { email: 'not-an-address' } }),
      );
      assert.ok(e instanceof PaymentInvalidError, String(e));
      assert.equal(e.params['field'], 'customer');
      for (const id of ['', 'a b', '../x']) {
        await assert.rejects(payment.deleteCustomer(id), PaymentInvalidError);
      }
      assert.equal(calls?.(), before);
      const saved = await payment.saveCustomer({ customer: opened().customer ?? CUSTOMER });
      assert.notEqual(saved.id, '');
      await payment.deleteCustomer(saved.id);
    });

    test(`[payment-t382] saves a payment method, lists it, pays with it and forgets it`, async (context) => {
      if (!has('saved-methods')) {
        context.skip();
      }
      const { payment, paymentMethod, methodToken, methodOwner } = opened();
      const token = methodToken ?? paymentMethod;
      assert.ok(token !== undefined, 'a driver with saved-methods gives a methodToken');
      const customerId = has('saved-customers')
        ? (await payment.saveCustomer({ customer: opened().customer ?? CUSTOMER })).id
        : undefined;
      const owned = customerId === undefined ? {} : { customerId };
      // The owner a driver without customers still needs to save and to forget a method.
      const kept =
        customerId === undefined && opened().methodOwnerOnSave === true
          ? { customerId: methodOwner }
          : owned;
      const saved = await payment.saveMethod({ ...kept, paymentMethod: token });
      assert.notEqual(saved.id, '');
      assert.equal(typeof saved.kind, 'string');
      // Never more of a card than a receipt shows.
      assert.ok(saved.last4 === undefined || /^[0-9]{2,4}$/.test(saved.last4), 'last4');
      const owner = customerId ?? methodOwner;
      if (owner !== undefined) {
        const listed = await payment.listMethods(owner);
        assert.ok(
          listed.some((i) => i.id === saved.id),
          'the saved method is not listed',
        );
      }
      if (has('create')) {
        const paid = await payment.create({
          ...request({}, 'create'),
          ...owned,
          paymentMethod: opened().savedPaymentMethod?.(saved) ?? saved.id,
        });
        assertPayment(paid);
      }
      await payment.deleteMethod({ ...kept, methodId: saved.id });
    });

    test(`[payment-t383] refuses a customer id it cannot use, before the call`, async (context) => {
      const { payment, calls, paymentMethod, methodToken } = opened();
      const before = calls?.();
      if (has('saved-customers')) {
        if (!has('saved-methods')) {
          context.skip();
          return;
        }
        // A driver that keeps customers saves a method below one of them.
        const e = await testTool.rejectionOf(
          payment.saveMethod({ paymentMethod: methodToken ?? paymentMethod ?? 'token' }),
        );
        assert.ok(e instanceof PaymentInvalidError, String(e));
        assert.equal(e.params['field'], 'customer-id');
      } else if (has('create')) {
        const e = await testTool.rejectionOf(
          payment.create({
            ...request({}, 'create'),
            customerId: 'cus-1',
            ...(paymentMethod === undefined ? {} : { paymentMethod }),
          }),
        );
        assert.ok(e instanceof PaymentInvalidError, String(e));
        assert.equal(e.params['field'], 'customer-id');
      } else {
        context.skip();
        return;
      }
      assert.equal(calls?.(), before);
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
          : payment.create(request({}, 'create'));
      await assert.rejects(running, PaymentUnavailableError);
    });
  });
}
