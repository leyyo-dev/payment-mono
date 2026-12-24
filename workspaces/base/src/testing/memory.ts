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
  type PaymentDispute,
  type PaymentDisputeStatus,
  type PaymentErrorClass,
  type PaymentEvent,
  type PaymentFeature,
  type PaymentHook,
  type PaymentNotification,
  type PaymentOptions,
  type PaymentRefund,
  type PaymentSavedCustomer,
  type PaymentSavedMethod,
  type PaymentSettings,
  type WireCancel,
  type WireCapture,
  type WireCheckout,
  type WireCreate,
  type WireCustomerSave,
  type WireDisputeAnswer,
  type WireMethodDelete,
  type WireMethodSave,
  type WireNotification,
  type WireOrder,
  type WireRefund,
  type WireSplit,
  type WireSplitRelease,
} from '@leyyo/payment';

/** The options of a memory connection: only those every driver shares (the limits). */
export type PaymentMemoryOptions = PaymentOptions;

/** A payment as `PaymentMemory` keeps it: always with its amount. */
export type PaymentMemoryPayment = Payment & { readonly amount: PaymentAmount };

/** A payment `PaymentMemory` keeps, with the order it was made from. */
export interface PaymentMemoryRecord {
  /** The payment as `get` answers it. */
  readonly payment: PaymentMemoryPayment;
  /** The order as the driver got it (checked, the items always there). */
  readonly order: WireOrder;
  /** The refunds of the payment, oldest first. */
  readonly refunds: readonly PaymentRefund[];
  /** The shares given back so far, as the refunds named them. */
  readonly refundSplits: readonly WireSplit[];
  /** The sellers whose share was released. */
  readonly released: readonly string[];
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
 * `PaymentConflictError`. The `splits` of an order stay in its record (`order.splits`, those of a
 * partial capture instead of them), a refund takes from each seller and fee at most what it got,
 * `releaseSplit` adds the seller to `released` and `holdSplit` removes it. `notificationOf(id)` makes a signed notification that `verify` takes.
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
    'get-dispute',
    'answer-dispute',
    'saved-customers',
    'saved-methods',
    'splits',
    'release-split',
    'hold-split',
  ];

  private readonly _disputes = new Map<string, PaymentDispute>();
  private readonly _customers = new Map<string, PaymentSavedCustomer>();
  private readonly _methods = new Map<string, PaymentSavedMethod>();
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

  /**
   * Forgets the payments, the disputes, the customers, the saved methods and the idempotency
   * keys; the ids go on counting.
   */
  clear(): void {
    this._records.clear();
    this._keys.clear();
    this._disputes.clear();
    this._customers.clear();
    this._methods.clear();
  }

  /**
   * Opens a dispute of a payment whose money was taken, as if its customer asked the bank for the
   * money back: `needs-response`, to answer within a week, for all of the payment or `amount`.
   * @throws {PaymentNotFoundError} for an unknown id; {PaymentRejectedError} for a payment whose
   * money was not taken.
   */
  dispute(paymentId: string, amount?: PaymentAmount): PaymentDispute {
    const { payment } = this._get(paymentId, 'dispute');
    if (payment.status !== 'succeeded' && payment.status !== 'partially-refunded') {
      this._reject('dispute');
    }
    this._count++;
    const dispute: PaymentDispute = {
      id: `memory-dispute-${String(this._count)}`,
      paymentId,
      status: 'needs-response',
      providerStatus: 'needs-response',
      amount: amount ?? payment.amount,
      reason: 'general',
      respondBy: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
    };
    this._disputes.set(dispute.id, dispute);
    return dispute;
  }

  /**
   * Ends a dispute as the bank would: `won` or `lost`.
   * @throws {PaymentNotFoundError} for an unknown id; {PaymentRejectedError} for one that ended.
   */
  resolveDispute(disputeId: string, status: 'won' | 'lost'): PaymentDispute {
    return this._moveDispute(disputeId, status, 'resolve-dispute');
  }

  /**
   * A notification of the dispute's current state, signed as `verify` takes it; its event has
   * `disputeId` and `disputeStatus`.
   * @throws {PaymentNotFoundError} for an unknown id.
   */
  disputeNotificationOf(disputeId: string): PaymentNotification {
    const dispute = this._getDispute(disputeId, 'notify');
    this._count++;
    return this._signed({
      id: `memory-event-${String(this._count)}`,
      type: `dispute.${dispute.status}`,
      paymentId: dispute.paymentId,
      disputeId: dispute.id,
      disputeStatus: dispute.status,
      amount: dispute.amount,
      occurredAt: new Date().toISOString(),
    });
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
    return this._signed({
      id: `memory-event-${String(this._count)}`,
      type: `payment.${payment.status}`,
      paymentId: payment.id,
      status: payment.status,
      amount: payment.amount,
      reference: payment.reference,
      occurredAt: new Date().toISOString(),
    });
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
      if (wire.customerId !== undefined) {
        // A saved method pays only for the customer it was saved for.
        this._getCustomer(wire.customerId, 'create');
        if (this._methods.get(wire.paymentMethod ?? '')?.customerId !== wire.customerId) {
          this._reject('create');
        }
      }
      const payment = this._new(wire, 'requires-action');
      const done =
        wire.paymentMethod === undefined
          ? {
              ...payment,
              action: { kind: 'client' as const, token: `${payment.id}_secret` },
            }
          : this._paid(payment, wire);
      return this._put(this._recordOf(done, wire), done).payment;
    });
  }

  protected override createCheckout(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCheckout,
  ): Promise<PaymentCheckout> {
    return this._once(wire.idempotencyKey, wire, () => {
      const payment = this._new(wire, 'requires-action');
      const url = `https://payment.memory.invalid/checkout/${payment.id}`;
      const waiting: PaymentMemoryPayment = { ...payment, action: { kind: 'redirect', url } };
      this._put(this._recordOf(waiting, wire), waiting);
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
      const { splits } = wire;
      if (splits?.some((s) => !this._hasSeller(record, s.seller)) === true) {
        this.refuse('capture', 'splits');
      }
      const captured: PaymentMemoryPayment = {
        ...payment,
        status: 'succeeded',
        providerStatus: 'succeeded',
        capturedAmount: { value: taken, currency: payment.amount.currency },
      };
      const order = splits === undefined ? record.order : { ...record.order, splits };
      return this._put({ ...record, order }, captured).payment;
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
      const splits = wire.splits ?? [];
      this._checkGivenBack(record, splits);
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
        refundSplits: [...record.refundSplits, ...splits],
      });
      return refund;
    });
  }

  protected override releasePaymentSplit(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireSplitRelease,
  ): Promise<void> {
    return this._once(wire.idempotencyKey, wire, () => {
      const record = this._get(wire.paymentId, 'release-split');
      const { payment, released } = record;
      if (!this._hasSeller(record, wire.seller)) {
        this.refuse('release-split', 'seller');
      }
      if (released.includes(wire.seller)) {
        return;
      }
      if (payment.status !== 'succeeded' && payment.status !== 'partially-refunded') {
        this._reject('release-split');
      }
      this._records.set(payment.id, { ...record, released: [...released, wire.seller] });
    });
  }

  protected override holdPaymentSplit(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireSplitRelease,
  ): Promise<void> {
    return this._once(wire.idempotencyKey, wire, () => {
      const record = this._get(wire.paymentId, 'hold-split');
      if (!this._hasSeller(record, wire.seller)) {
        this.refuse('hold-split', 'seller');
      }
      const released = record.released.filter((s) => s !== wire.seller);
      this._records.set(record.payment.id, { ...record, released });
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
        paymentId?: string;
        status?: Payment['status'];
        disputeId?: string;
        disputeStatus?: PaymentDisputeStatus;
        amount?: PaymentAmount;
        reference?: string;
        occurredAt: string;
      };
      return [
        {
          id: body.id,
          type: body.type,
          ...(body.paymentId === undefined ? {} : { paymentId: body.paymentId }),
          ...(body.status === undefined ? {} : { status: body.status }),
          ...(body.disputeId === undefined ? {} : { disputeId: body.disputeId }),
          ...(body.disputeStatus === undefined ? {} : { disputeStatus: body.disputeStatus }),
          ...(body.amount === undefined ? {} : { amount: body.amount }),
          ...(body.reference === undefined ? {} : { reference: body.reference }),
          occurredAt: new Date(body.occurredAt),
        },
      ];
    });
  }

  protected override readDispute(
    _native: Map<string, PaymentMemoryRecord>,
    disputeId: string,
  ): Promise<PaymentDispute> {
    return this._failing(() => this._getDispute(disputeId, 'get-dispute'));
  }

  /** `accept` loses the dispute at once; `contest` leaves it `under-review` until `resolveDispute`. */
  protected override answerPaymentDispute(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireDisputeAnswer,
  ): Promise<PaymentDispute> {
    return this._once(wire.idempotencyKey, wire, () => {
      const { status } = this._getDispute(wire.disputeId, 'answer-dispute');
      if (status !== 'needs-response' && status !== 'inquiry') {
        this._reject('answer-dispute');
      }
      return this._moveDispute(
        wire.disputeId,
        wire.action === 'accept' ? 'lost' : 'under-review',
        'answer-dispute',
      );
    });
  }

  protected override saveProviderCustomer(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireCustomerSave,
  ): Promise<PaymentSavedCustomer> {
    return this._once(wire.idempotencyKey, wire, () => {
      this._count++;
      const customer: PaymentSavedCustomer = {
        id: `memory-customer-${String(this._count)}`,
        ...(wire.customer.id === undefined ? {} : { reference: wire.customer.id }),
      };
      this._customers.set(customer.id, customer);
      return customer;
    });
  }

  protected override deleteProviderCustomer(
    _native: Map<string, PaymentMemoryRecord>,
    customerId: string,
  ): Promise<void> {
    return this._failing(() => {
      this._getCustomer(customerId, 'delete-customer');
      this._customers.delete(customerId);
      for (const method of [...this._methods.values()]) {
        if (method.customerId === customerId) {
          this._methods.delete(method.id);
        }
      }
    });
  }

  protected override savePaymentMethod(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireMethodSave,
  ): Promise<PaymentSavedMethod> {
    return this._once(wire.idempotencyKey, wire, () => {
      // The base refused a save without a customer: the driver has `saved-customers`.
      const { id: customerId } = this._getCustomer(wire.customerId ?? '', 'save-method');
      this._count++;
      const method: PaymentSavedMethod = {
        id: `memory-method-${String(this._count)}`,
        customerId,
        kind: 'card',
        brand: 'memory',
        last4: '0000',
        expiryMonth: 12,
        expiryYear: new Date().getUTCFullYear() + 2,
      };
      this._methods.set(method.id, method);
      return method;
    });
  }

  protected override listPaymentMethods(
    _native: Map<string, PaymentMemoryRecord>,
    customerId: string,
  ): Promise<readonly PaymentSavedMethod[]> {
    return this._failing(() => {
      this._getCustomer(customerId, 'list-methods');
      return [...this._methods.values()].filter((m) => m.customerId === customerId);
    });
  }

  protected override deletePaymentMethod(
    _native: Map<string, PaymentMemoryRecord>,
    wire: WireMethodDelete,
  ): Promise<void> {
    return this._failing(() => {
      const method = this._methods.get(wire.methodId);
      if (
        method === undefined ||
        (wire.customerId !== undefined && method.customerId !== wire.customerId)
      ) {
        throw new PaymentNotFoundError({
          connection: this.name,
          driver: this.tech,
          op: 'delete-method',
        });
      }
      this._methods.delete(method.id);
    });
  }

  /** A notification of `event`, signed with the connection's key. */
  private _signed(event: Readonly<Record<string, unknown>>): PaymentNotification {
    const body = JSON.stringify(event);
    const signature = webhookHmac.hmac('sha256', this._secret, body, 'hex');
    return { headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: signature }, body };
  }

  /**
   * @throws {PaymentNotFoundError} for an unknown id.
   */
  private _getDispute(disputeId: string, op: string): PaymentDispute {
    const dispute = this._disputes.get(disputeId);
    if (dispute === undefined) {
      throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return dispute;
  }

  /**
   * @throws {PaymentNotFoundError} for an unknown id.
   */
  private _getCustomer(customerId: string, op: string): PaymentSavedCustomer {
    const customer = this._customers.get(customerId);
    if (customer === undefined) {
      throw new PaymentNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return customer;
  }

  /**
   * The dispute in `status`, without its deadline once it needs no answer.
   * @throws {PaymentRejectedError} for a dispute that ended.
   */
  private _moveDispute(
    disputeId: string,
    status: PaymentDisputeStatus,
    op: string,
  ): PaymentDispute {
    const { respondBy, ...dispute } = this._getDispute(disputeId, op);
    if (dispute.status === 'won' || dispute.status === 'lost') {
      this._reject(op);
    }
    const moved: PaymentDispute = {
      ...dispute,
      status,
      providerStatus: status,
      ...(status === 'needs-response' && respondBy !== undefined ? { respondBy } : {}),
    };
    this._disputes.set(disputeId, moved);
    return moved;
  }

  /** The record of a new payment. */
  private _recordOf(payment: PaymentMemoryPayment, order: WireOrder): PaymentMemoryRecord {
    return { payment, order, refunds: [], refundSplits: [], released: [] };
  }

  private _hasSeller(record: PaymentMemoryRecord, seller: string): boolean {
    return record.order.splits?.some((s) => s.seller === seller) === true;
  }

  /**
   * Checks the shares of a refund against what the sellers and the platform got.
   * @throws {PaymentInvalidError} `splits` for a seller without a share of the payment;
   * {PaymentRejectedError} for more than what is left of a share or of its fee.
   */
  private _checkGivenBack(record: PaymentMemoryRecord, splits: readonly WireSplit[]): void {
    for (const split of splits) {
      const share = record.order.splits?.find((s) => s.seller === split.seller);
      if (share === undefined) {
        this.refuse('refund', 'splits');
      }
      const back = [...record.refundSplits, split].filter((s) => s.seller === split.seller);
      const amount = back.reduce((sum, s) => sum + s.amount.value, 0);
      const fee = back.reduce((sum, s) => sum + (s.fee?.value ?? 0), 0);
      if (amount > share.amount.value || fee > (share.fee?.value ?? 0)) {
        this._reject('refund');
      }
    }
  }

  /** A new payment of an order, in `status`. */
  private _new(order: WireOrder, status: Payment['status']): PaymentMemoryPayment {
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
  private _paid(payment: PaymentMemoryPayment, order: WireOrder): PaymentMemoryPayment {
    return order.capture === 'manual'
      ? this._settled(payment, 'authorized')
      : { ...this._settled(payment, 'succeeded'), capturedAmount: payment.amount };
  }

  /** The payment in `status`, without the action it waited for. */
  private _settled(payment: PaymentMemoryPayment, status: Payment['status']): PaymentMemoryPayment {
    return {
      id: payment.id,
      status,
      providerStatus: status,
      amount: payment.amount,
      ...(payment.reference === undefined ? {} : { reference: payment.reference }),
    };
  }

  private _put(record: PaymentMemoryRecord, payment: PaymentMemoryPayment): PaymentMemoryRecord {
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
