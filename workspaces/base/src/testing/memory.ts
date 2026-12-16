import { randomBytes } from 'node:crypto';
import type { HookSet } from '@leyyo/core';
import { webhookHmac } from '@leyyo/webhook-signature';
import {
  PaymentBase,
  PaymentConflictError,
  PaymentNotFoundError,
  PaymentRejectedError,
  PaymentSetup,
  type Payment,
  type PaymentAmount,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentNotification,
  type PaymentOptions,
  type PaymentRefund,
  type PaymentSettings,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireNotification,
  type WireOrder,
  type WireRefund,
} from '@leyyo/payment';

/** The options of a memory connection: only those every driver shares (the limits). */
export type PaymentMemoryOptions = PaymentOptions;

/** A payment `PaymentMemory` keeps, with the order it was made from. */
export interface PaymentMemoryRecord {
  /** The payment as `get` answers it. */
  readonly payment: Payment;
  /** The order as the driver got it (checked, the items always there). */
  readonly order: WireOrder;
  /** The refunds of the payment, oldest first. */
  readonly refunds: readonly PaymentRefund[];
}

/** The header that carries the signature of a memory notification. */
const SIGNATURE_HEADER = 'memory-signature';

/** The setup of `PaymentMemory`: `.configure({ ... })` with options only, `.attach()`. */
export class PaymentMemorySetup extends PaymentSetup<PaymentMemory, PaymentMemoryOptions> {}

/**
 * A payment connection that charges nothing, for tests of code that takes payments:
 * `PaymentMemory.create().configure({}).attach()`. It has every feature and keeps every payment
 * and refund in memory with the life of a real one: a `create` with a `paymentMethod` succeeds
 * (or is `authorized` with `capture: 'manual'`), one without it and a `checkout` wait in
 * `requires-action` until `complete(id)`; `capture` takes an authorized payment, `cancel` voids
 * one whose money was not taken, `refund` gives back at most what is left. The same idempotency
 * key answers the first result again, and with another request fails with
 * `PaymentConflictError`. `notificationOf(id)` makes a signed notification that `verify` takes.
 * `failNext(e)` makes the next operation fail, `failOpen(e)` every open until it is cleared,
 * `$testDrop(e)` (only for tests) the pings and operations of the open connection. It has no
 * config: `.configure(...)` takes only options (`leyyo.core.config.no-config` otherwise).
 */
export class PaymentMemory extends PaymentBase<Map<string, PaymentMemoryRecord>> {
  /** Opens at start unless `eager: false` (or the area's `_EAGER` key) says otherwise. */
  static override defaultEager = true;

  readonly features: readonly PaymentFeature[] = [
    'create',
    'checkout',
    'get',
    'capture',
    'partial-capture',
    'cancel',
    'refund',
    'partial-refund',
    'verify',
  ];

  private readonly _records = new Map<string, PaymentMemoryRecord>();
  /** The answer of each idempotency key, with the request it came with. */
  private readonly _keys = new Map<
    string,
    { readonly request: string; readonly answer: unknown }
  >();
  /** The key of the notifications of this connection, new for each one. */
  private readonly _secret = randomBytes(32);
  private _count = 0;
  private _next: Error | undefined;
  private _openError: Error | undefined;
  private _dropError: Error | undefined;

  /** The setup of a memory connection; `main` without a name. */
  static create(name?: string): PaymentMemorySetup {
    return new PaymentMemorySetup(
      name,
      (settings, n, _library, hooks) => new PaymentMemory(n, settings, hooks),
      undefined,
    );
  }

  /** @internal */
  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentMemoryOptions, PaymentMemoryOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('memory', name, settings, undefined, hooks);
  }

  /** The payments so far, oldest first; kept after `close`. */
  get records(): readonly PaymentMemoryRecord[] {
    return [...this._records.values()];
  }

  /** The last payment made; `undefined` before the first. */
  get last(): PaymentMemoryRecord | undefined {
    return this.records.at(-1);
  }

  /** Forgets the payments and the idempotency keys; the ids go on counting. */
  clear(): void {
    this._records.clear();
    this._keys.clear();
  }

  /**
   * Finishes a payment that waits for the customer, as if the customer paid on the provider's
   * page: `succeeded`, or `authorized` for a manual capture.
   * @throws {PaymentNotFoundError} for an unknown id; {PaymentRejectedError} for a payment that
   * does not wait for the customer.
   */
  complete(paymentId: string): Payment {
    const record = this._get(paymentId, 'complete');
    if (record.payment.status !== 'requires-action') {
      throw new PaymentRejectedError({ connection: this.name, driver: this.tech, op: 'complete' });
    }
    return this._put(record, this._paid(record.payment, record.order)).payment;
  }

  /**
   * A notification of the payment's current state, signed as `verify` takes it: a JSON body
   * (`id`, `type`, `paymentId`, `status`, `amount`, `reference`) and the `memory-signature`
   * header, the HMAC-SHA256 of the body with the connection's own key.
   * @throws {PaymentNotFoundError} for an unknown id.
   */
  notificationOf(paymentId: string): PaymentNotification {
    const { payment } = this._get(paymentId, 'notify');
    this._count++;
    const body = JSON.stringify({
      id: `memory-event-${String(this._count)}`,
      type: `payment.${payment.status}`,
      paymentId: payment.id,
      status: payment.status,
      amount: payment.amount,
      reference: payment.reference,
      occurredAt: new Date().toISOString(),
    });
    const signature = webhookHmac.hmac('sha256', this._secret, body, 'hex');
    return { headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signature }, body };
  }

  /**
   * Makes the next operation fail with `error`, after its request was checked; an error of the
   * package's classes comes out as it is, any other as `PaymentProviderError` with it as the
   * cause. Nothing is kept.
   */
  failNext(error: Error): void {
    this._next = error;
  }

  /**
   * Makes every open fail with `error`, as a provider that cannot be reached would
   * (`PaymentUnavailableError`); `undefined` lets it open again.
   */
  failOpen(error: Error | undefined): void {
    this._openError = error;
  }

  /**
   * Only for tests: makes the pings and operations of the open connection fail with `error`, as
   * a provider cut off after it opened would (`PaymentUnavailableError`); `undefined` lets it
   * answer again. The connection stays open.
   */
  $testDrop(error: Error | undefined): void {
    this._dropError = error;
  }

  protected open(): Promise<Map<string, PaymentMemoryRecord>> {
    return this._openError === undefined
      ? Promise.resolve(this._records)
      : Promise.reject(this._openError);
  }

  protected disconnect(): Promise<void> {
    return Promise.resolve();
  }

  protected override pingServer(
    native: Map<string, PaymentMemoryRecord>,
    signal: AbortSignal,
  ): Promise<void> {
    return this._dropError === undefined
      ? super.pingServer(native, signal)
      : Promise.reject(this._dropError);
  }

  protected errorClassOf(): PaymentErrorClass | undefined {
    return undefined;
  }

  protected override createPayment(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCreate,
  ): Promise<Payment> {
    return this._once(wire.idempotencyKey, wire, () => {
      const payment = this._new(wire, 'requires-action');
      const done =
        wire.paymentMethod === undefined
          ? {
              ...payment,
              action: { kind: 'client' as const, token: `${payment.id}_secret` },
            }
          : this._paid(payment, wire);
      return this._put({ payment: done, order: wire, refunds: [] }, done).payment;
    });
  }

  protected override createCheckout(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCheckout,
  ): Promise<PaymentCheckout> {
    return this._once(wire.idempotencyKey, wire, () => {
      const payment = this._new(wire, 'requires-action');
      const url = `https://payment.memory.invalid/checkout/${payment.id}`;
      const waiting: Payment = { ...payment, action: { kind: 'redirect', url } };
      this._put({ payment: waiting, order: wire, refunds: [] }, waiting);
      return {
        id: `${payment.id}-checkout`,
        url,
        paymentId: payment.id,
        ...(wire.expiresAt === undefined ? {} : { expiresAt: wire.expiresAt }),
      };
    });
  }

  protected override readPayment(
    _native: Map<string, PaymentMemoryRecord>,
    paymentId: string,
  ): Promise<Payment> {
    return this._failing(() => this._get(paymentId, 'get').payment);
  }

  protected override capturePayment(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCapture,
  ): Promise<Payment> {
    return this._once(wire.idempotencyKey, wire, () => {
      const record = this._get(wire.paymentId, 'capture');
      const { payment } = record;
      const taken = this._within(wire.amount, payment.amount, payment.amount.value, 'capture');
      if (payment.status !== 'authorized') {
        this._reject('capture');
      }
      const captured: Payment = {
        ...payment,
        status: 'succeeded',
        providerStatus: 'succeeded',
        capturedAmount: { value: taken, currency: payment.amount.currency },
      };
      return this._put(record, captured).payment;
    });
  }

  protected override cancelPayment(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCancel,
  ): Promise<Payment> {
    return this._once(wire.idempotencyKey, wire, () => {
      const record = this._get(wire.paymentId, 'cancel');
      const { status } = record.payment;
      if (status !== 'requires-action' && status !== 'authorized' && status !== 'pending') {
        this._reject('cancel');
      }
      const canceled = this._settled(record.payment, 'canceled');
      return this._put(record, canceled).payment;
    });
  }

  protected override refundPayment(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireRefund,
  ): Promise<PaymentRefund> {
    return this._once(wire.idempotencyKey, wire, () => {
      const record = this._get(wire.paymentId, 'refund');
      const { payment } = record;
      if (payment.status !== 'succeeded' && payment.status !== 'partially-refunded') {
        this._reject('refund');
      }
      const captured = payment.capturedAmount?.value ?? payment.amount.value;
      const left = captured - (payment.refundedAmount?.value ?? 0);
      const value = this._within(wire.amount, payment.amount, left, 'refund');
      const { currency } = payment.amount;
      this._count++;
      const refund: PaymentRefund = {
        id: `memory-refund-${String(this._count)}`,
        paymentId: payment.id,
        status: 'succeeded',
        providerStatus: 'succeeded',
        amount: { value, currency },
      };
      const refunded = captured - left + value;
      const status = refunded === captured ? 'refunded' : 'partially-refunded';
      this._records.set(payment.id, {
        ...record,
        payment: {
          ...payment,
          status,
          providerStatus: status,
          refundedAmount: { value: refunded, currency },
        },
        refunds: [...record.refunds, refund],
      });
      return refund;
    });
  }

  protected override verifyNotification(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireNotification,
  ): Promise<readonly PaymentEvent[]> {
    return this._failing(() => {
      const expected = webhookHmac.hmac('sha256', this._secret, wire.bytes, 'hex');
      if (!webhookHmac.isEqual(expected, wire.headers[SIGNATURE_HEADER])) {
        this.unverified('signature');
      }
      const body = JSON.parse(wire.text) as {
        id: string;
        type: string;
        paymentId: string;
        status: Payment['status'];
        amount: PaymentAmount;
        reference?: string;
        occurredAt: string;
      };
      return [
        {
          id: body.id,
          type: body.type,
          paymentId: body.paymentId,
          status: body.status,
          amount: body.amount,
          ...(body.reference === undefined ? {} : { reference: body.reference }),
          occurredAt: new Date(body.occurredAt),
        },
      ];
    });
  }

  /** A new payment of an order, in `status`. */
  private _new(order: WireOrder, status: Payment['status']): Payment {
    this._count++;
    return {
      id: `memory-${String(this._count)}`,
      status,
      providerStatus: status,
      amount: { value: order.amount.value, currency: order.amount.currency },
      reference: order.reference,
    };
  }

  /** The payment once the customer paid: `succeeded`, or `authorized` for a manual capture. */
  private _paid(payment: Payment, order: WireOrder): Payment {
    return order.capture === 'manual'
      ? this._settled(payment, 'authorized')
      : { ...this._settled(payment, 'succeeded'), capturedAmount: payment.amount };
  }

  /** The payment in `status`, without the action it waited for. */
  private _settled(payment: Payment, status: Payment['status']): Payment {
    return {
      id: payment.id,
      status,
      providerStatus: status,
      amount: payment.amount,
      ...(payment.reference === undefined ? {} : { reference: payment.reference }),
    };
  }

  private _put(record: PaymentMemoryRecord, payment: Payment): PaymentMemoryRecord {
    const next = { ...record, payment };
    this._records.set(payment.id, next);
    return next;
  }

  /**
   * @throws {PaymentNotFoundError} for an unknown id.
   */
  private _get(paymentId: string, op: string): PaymentMemoryRecord {
    const record = this._records.get(paymentId);
    if (record === undefined) {
      throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return record;
  }

  /**
   * The value of an amount of a capture or a refund, all of `left` without one.
   * @throws {PaymentRejectedError} for another currency or more than `left`.
   */
  private _within(
    amount: PaymentAmount | undefined,
    of: PaymentAmount,
    left: number,
    op: string,
  ): number {
    if (amount === undefined) {
      return left;
    }
    if (amount.currency !== of.currency || amount.value > left) {
      this._reject(op);
    }
    return amount.value;
  }

  private _reject(op: string): never {
    throw new PaymentRejectedError({ connection: this.name, driver: this.tech, op });
  }

  /**
   * Runs `work` once per idempotency key: the same key and request answer the first result
   * again.
   * @throws {PaymentConflictError} for a key used before with another request.
   */
  private _once<T>(key: string, wire: object, work: () => T): Promise<T> {
    return this._failing(() => {
      const request = JSON.stringify({ ...wire, idempotencyKey: undefined });
      const known = this._keys.get(key);
      if (known !== undefined) {
        if (known.request !== request) {
          throw new PaymentConflictError({
            connection: this.name,
            driver: this.tech,
            op: 'idempotency',
          });
        }
        return known.answer as T;
      }
      const answer = work();
      this._keys.set(key, { request, answer });
      return answer;
    });
  }

  /** Runs `work`, failing with the error of `$testDrop` or `failNext` first. */
  private async _failing<T>(work: () => T): Promise<T> {
    const next = this._dropError ?? this._next;
    if (this._dropError === undefined) {
      this._next = undefined;
    }
    await Promise.resolve();
    if (next !== undefined) {
      throw next;
    }
    return work();
  }
}
