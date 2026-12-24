import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { networkErrors, type HookSet } from '@leyyo/core';
import type { PaymentAmount, PaymentNotification } from '@leyyo/payment';
import type {
  BillingCheckout,
  BillingEvent,
  BillingInvoice,
  BillingItem,
  BillingPortal,
  BillingSubscription,
} from '../answer.ts';
import {
  BillingBase,
  type BillingErrorClass,
  type BillingOptions,
  type BillingSettings,
} from '../base.ts';
import { BillingConflictError } from '../billing-conflict.error.ts';
import type { BillingEventKind } from '../billing-event-kind.ts';
import { BillingFeatureItems, type BillingFeature } from '../billing-feature.ts';
import { BillingNotFoundError } from '../billing-not-found.error.ts';
import { BillingRejectedError } from '../billing-rejected.error.ts';
import type { BillingStatus } from '../billing-status.ts';
import type { BillingHook } from '../hooks.ts';
import type { BillingOperation } from '../metrics.ts';
import type {
  WireBillingCheckout,
  WireBillingItem,
  WireBillingNotification,
  WireBillingOrder,
  WireChange,
  WireInvoices,
  WirePortal,
  WireResume,
  WireStop,
  WireSubscribe,
  WireUsage,
} from '../request.ts';
import { BillingSetup } from '../setup.ts';

/** The options of a memory connection: only those of every driver. */
export type BillingMemoryOptions = BillingOptions;

/** A subscription the memory connection keeps, with what was asked for it. */
export interface BillingMemoryRecord {
  /** The request that made it, as the driver got it. */
  readonly wire: WireSubscribe | WireBillingCheckout;
  /** The subscription as `get` answers it. */
  subscription: BillingSubscription;
  /** Its invoices, newest first. */
  readonly invoices: BillingInvoice[];
}

/** What the connection did for an idempotency key. */
interface KeyedAnswer {
  readonly request: string;
  readonly answer: unknown;
}

/** The setup of `BillingMemory`: `.configure({})`, `.attach()`. */
export class BillingMemorySetup extends BillingSetup<BillingMemory, BillingMemoryOptions> {}

/** The header of the signature of a memory notification. */
const SIGNATURE_HEADER = 'memory-signature';
const DAY_MS = 86_400_000;
/** The period of every memory subscription. */
const PERIOD_MS = 30 * DAY_MS;

/**
 * A billing connection that keeps its subscriptions in memory, for the tests of code that bills:
 * no provider, no network. It has every feature. `subscribe` answers an `active` subscription
 * (`trialing` with `trialDays`), `checkout` an address of `.example`; `complete(checkoutId)` does
 * what the customer does there. A second call with the same idempotency key answers the first one's
 * answer, with another request `BillingConflictError`. `move(id, status)` changes where a
 * subscription stands as the provider would, `bill(id, ...)` adds an invoice, and
 * `notificationOf(id, kind)` makes a signed notification that `verify` takes. `failNext(e)` makes
 * the next operation fail, `failOpen(e)` every open until it is cleared, `$testDrop(e)` (only for
 * tests) the pings and operations of the open connection. No time passes in it: nothing is renewed.
 * It has no config: `.configure(...)` takes only options (`leyyo.core.config.no-config` otherwise).
 */
export class BillingMemory extends BillingBase<Map<string, BillingMemoryRecord>> {
  /** Opens at start unless `eager: false` (or the area's `_EAGER` key) says otherwise. */
  static override defaultEager = true;

  readonly features: readonly BillingFeature[] = BillingFeatureItems;

  private readonly _records = new Map<string, BillingMemoryRecord>();
  /** The checkouts the customer has not finished. */
  private readonly _checkouts = new Map<string, WireBillingCheckout>();
  /** What was done for each operation and idempotency key. */
  private readonly _keys = new Map<string, KeyedAnswer>();
  private readonly _usages: WireUsage[] = [];
  private readonly _secret = randomBytes(16).toString('hex');
  private _count = 0;
  private _next: Error | undefined;
  private _openError: Error | undefined;
  private _dropError: Error | undefined;

  /** The setup of a memory connection; `main` without a name. */
  static create(name?: string): BillingMemorySetup {
    return new BillingMemorySetup(
      name,
      (settings, n, _library, hooks) => new BillingMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: BillingSettings<BillingMemoryOptions, BillingMemoryOptions>,
    hooks: HookSet<BillingHook> | undefined,
  ) {
    super('memory', name, settings, undefined, hooks);
  }

  /** The subscriptions made so far, oldest first. */
  get records(): readonly BillingMemoryRecord[] {
    return [...this._records.values()];
  }

  /** The usage recorded so far, oldest first. */
  get usages(): readonly WireUsage[] {
    return this._usages;
  }

  /**
   * Finishes a checkout as the customer would: its subscription is made and answered.
   * @throws {BillingNotFoundError} for an unknown or finished checkout.
   */
  complete(checkoutId: string): BillingSubscription {
    const wire = this._checkouts.get(checkoutId);
    if (wire === undefined) {
      throw new BillingNotFoundError({ connection: this.name, driver: this.tech, op: 'complete' });
    }
    this._checkouts.delete(checkoutId);
    return this._make(wire, wire.customerId ?? this._id('customer'));
  }

  /**
   * Moves a subscription as the provider would (`past-due` after a failed payment, `active` after
   * a trial, `canceled` at the end of a period).
   * @throws {BillingNotFoundError} for an unknown id.
   */
  move(subscriptionId: string, status: BillingStatus): BillingSubscription {
    const record = this._get(subscriptionId, 'move');
    return this._put(record, {
      status,
      providerStatus: status,
      ...(status === 'canceled' ? { canceledAt: new Date(), endsAt: undefined } : {}),
    });
  }

  /**
   * Adds an invoice of a subscription as the provider would at a renewal, paid or failed.
   * @throws {BillingNotFoundError} for an unknown id.
   */
  bill(subscriptionId: string, amount: PaymentAmount, isPaid = true): BillingInvoice {
    const record = this._get(subscriptionId, 'bill');
    const status = isPaid ? 'paid' : 'failed';
    const now = new Date();
    const invoice: BillingInvoice = {
      id: this._id('invoice'),
      subscriptionId,
      status,
      providerStatus: status,
      amount,
      createdAt: now,
      ...(isPaid ? { paidAt: now } : {}),
    };
    record.invoices.unshift(invoice);
    return invoice;
  }

  /**
   * A notification about a subscription, signed as `verify` checks it; `payment-failed` and
   * `invoice-paid` carry its newest invoice.
   * @throws {BillingNotFoundError} for an unknown id.
   */
  notificationOf(subscriptionId: string, kind: BillingEventKind): PaymentNotification {
    const { subscription, invoices } = this._get(subscriptionId, 'notify');
    const isPayment = kind === 'payment-failed' || kind === 'invoice-paid';
    const body = JSON.stringify({
      id: this._id('event'),
      type: `subscription.${kind}`,
      kind,
      subscriptionId,
      customerId: subscription.customerId,
      status: subscription.status,
      reference: subscription.reference,
      ...(isPayment ? { invoiceId: invoices[0]?.id, amount: invoices[0]?.amount } : {}),
      occurredAt: new Date().toISOString(),
    });
    return { headers: { [SIGNATURE_HEADER]: this._sign(Buffer.from(body, 'utf8')) }, body };
  }

  /** Makes the next operation fail with `error`, as the driver's library would. */
  failNext(error: Error): void {
    this._next = error;
  }

  /**
   * Makes every open fail with `error`, as a provider that cannot be reached would
   * (`BillingUnavailableError`); `undefined` lets it open again.
   */
  failOpen(error: Error | undefined): void {
    this._openError = error;
  }

  /**
   * Only for tests: makes the pings and operations of the open connection fail with `error`, as
   * a provider cut off after it opened would (`BillingUnavailableError`); `undefined` lets it
   * answer again. The connection stays open.
   */
  $testDrop(error: Error | undefined): void {
    this._dropError = error;
  }

  protected open(): Promise<Map<string, BillingMemoryRecord>> {
    return this._openError === undefined
      ? Promise.resolve(this._records)
      : Promise.reject(this._openError);
  }

  protected disconnect(): Promise<void> {
    return Promise.resolve();
  }

  protected override pingServer(
    native: Map<string, BillingMemoryRecord>,
    signal: AbortSignal,
  ): Promise<void> {
    return this._dropError === undefined
      ? super.pingServer(native, signal)
      : Promise.reject(this._dropError);
  }

  /** A network error given to `failNext` is mapped as a driver maps it; nothing else has a class. */
  protected errorClassOf(e: unknown): BillingErrorClass | undefined {
    return networkErrors.isNetwork(e) ? this.classOfNetwork(e) : undefined;
  }

  protected override createSubscription(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireSubscribe,
  ): Promise<BillingSubscription> {
    return this._once('subscribe', wire, () => this._make(wire, wire.customerId));
  }

  protected override createCheckout(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireBillingCheckout,
  ): Promise<BillingCheckout> {
    return this._once('checkout', wire, () => {
      const id = this._id('checkout');
      this._checkouts.set(id, wire);
      return {
        id,
        url: `https://billing.example/checkout/${id}`,
        expiresAt: new Date(Date.now() + DAY_MS),
      };
    });
  }

  protected override readSubscription(
    _native: Map<string, BillingMemoryRecord>,
    subscriptionId: string,
  ): Promise<BillingSubscription> {
    return this._failing(() => this._get(subscriptionId, 'get').subscription);
  }

  protected override listSubscriptions(
    _native: Map<string, BillingMemoryRecord>,
    customerId: string,
  ): Promise<readonly BillingSubscription[]> {
    return this._failing(() =>
      this.records
        .map((r) => r.subscription)
        .filter((s) => s.customerId === customerId)
        .reverse(),
    );
  }

  protected override changeSubscription(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireChange,
  ): Promise<BillingSubscription> {
    return this._once('change', wire, () => {
      const record = this._going(wire.subscriptionId, 'change');
      const kept = record.subscription.items;
      return this._put(record, {
        items: wire.items.map((i) =>
          this._itemOf(
            i,
            kept.find((k) => i.priceId !== undefined && k.priceId === i.priceId),
          ),
        ),
      });
    });
  }

  protected override cancelSubscription(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireStop,
  ): Promise<BillingSubscription> {
    return this._failing(() => {
      const record = this._going(wire.subscriptionId, 'cancel');
      return wire.at === 'now'
        ? this.move(wire.subscriptionId, 'canceled')
        : this._put(record, { endsAt: record.subscription.currentPeriodEnd });
    });
  }

  /** A pause at the end of the period is kept as asked for now: no time passes in memory. */
  protected override pauseSubscription(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireStop,
  ): Promise<BillingSubscription> {
    return this._failing(() => {
      this._going(wire.subscriptionId, 'pause');
      return this.move(wire.subscriptionId, 'paused');
    });
  }

  protected override resumeSubscription(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireResume,
  ): Promise<BillingSubscription> {
    return this._once('resume', wire, () => {
      const record = this._going(wire.subscriptionId, 'resume');
      const isPaused = record.subscription.status === 'paused';
      return this._put(record, {
        endsAt: undefined,
        ...(isPaused ? { status: 'active', providerStatus: 'active' } : {}),
      });
    });
  }

  protected override listInvoices(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireInvoices,
  ): Promise<readonly BillingInvoice[]> {
    return this._failing(() =>
      this._get(wire.subscriptionId, 'invoices').invoices.slice(0, wire.limit),
    );
  }

  protected override createPortal(
    _native: Map<string, BillingMemoryRecord>,
    wire: WirePortal,
  ): Promise<BillingPortal> {
    return this._failing(() => ({ url: `https://billing.example/portal/${wire.customerId}` }));
  }

  /** Keeps the usage in `usages`; the same key once. */
  protected override sendUsage(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireUsage,
  ): Promise<void> {
    return this._once('record-usage', wire, () => {
      this._usages.push(wire);
    });
  }

  protected override verifyNotification(
    _native: Map<string, BillingMemoryRecord>,
    wire: WireBillingNotification,
  ): Promise<readonly BillingEvent[]> {
    return this._failing(() => {
      const expected = Buffer.from(this._sign(wire.bytes), 'hex');
      const given = Buffer.from(wire.headers[SIGNATURE_HEADER] ?? '', 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        this.unverified('signature');
      }
      const { occurredAt, ...event } = JSON.parse(wire.text) as Omit<BillingEvent, 'occurredAt'> & {
        occurredAt: string;
      };
      return [{ ...event, occurredAt: new Date(occurredAt) }];
    });
  }

  /** Makes a subscription and its first paid period, or its trial. */
  private _make(
    wire: WireSubscribe | WireBillingCheckout,
    customerId: string,
  ): BillingSubscription {
    const status = wire.trialDays === undefined ? 'active' : 'trialing';
    const now = new Date();
    const end = new Date(now.getTime() + this._periodOf(wire));
    const subscription: BillingSubscription = {
      id: this._id('subscription'),
      customerId,
      status,
      providerStatus: status,
      items: wire.items.map((i) => this._itemOf(i, undefined)),
      currentPeriodStart: now,
      currentPeriodEnd: end,
      ...(wire.trialDays === undefined ? {} : { trialEndsAt: end }),
      createdAt: now,
      reference: wire.reference,
    };
    this._records.set(subscription.id, { wire, subscription, invoices: [] });
    return subscription;
  }

  private _periodOf(wire: WireBillingOrder): number {
    return wire.trialDays === undefined ? PERIOD_MS : wire.trialDays * DAY_MS;
  }

  private _itemOf(item: WireBillingItem, kept: BillingItem | undefined): BillingItem {
    const { priceId, plan } = item;
    return {
      ...(priceId === undefined ? {} : { priceId }),
      ...(plan === undefined
        ? {}
        : {
            name: plan.name,
            unitAmount: { value: plan.amount.value, currency: plan.amount.currency },
            interval: plan.interval,
          }),
      ...(item.isMetered === true ? {} : { quantity: item.quantity ?? kept?.quantity ?? 1 }),
    };
  }

  private _put(
    record: BillingMemoryRecord,
    changes: Partial<BillingSubscription>,
  ): BillingSubscription {
    record.subscription = { ...record.subscription, ...changes };
    return record.subscription;
  }

  private _id(of: string): string {
    this._count++;
    return `memory-${of}-${String(this._count)}`;
  }

  /** The hex HMAC-SHA256 of a body with the secret of this connection. */
  private _sign(body: Uint8Array): string {
    return createHmac('sha256', this._secret).update(body).digest('hex');
  }

  /** @throws {BillingNotFoundError} for an unknown id. */
  private _get(subscriptionId: string, op: string): BillingMemoryRecord {
    const record = this._records.get(subscriptionId);
    if (record === undefined) {
      throw new BillingNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return record;
  }

  /**
   * A subscription that is not over.
   * @throws {BillingRejectedError} for one that is.
   */
  private _going(subscriptionId: string, op: BillingOperation): BillingMemoryRecord {
    const record = this._get(subscriptionId, op);
    if (['canceled', 'ended'].includes(record.subscription.status)) {
      throw new BillingRejectedError({
        connection: this.name,
        driver: this.tech,
        op,
        reason: record.subscription.status,
      });
    }
    return record;
  }

  /**
   * Does `work` once for an idempotency key.
   * @throws {BillingConflictError} for a key used with another request.
   */
  private _once<T>(
    op: BillingOperation,
    wire: { readonly idempotencyKey: string },
    work: () => T,
  ): Promise<T> {
    return this._failing(() => {
      const key = `${op}:${wire.idempotencyKey}`;
      const request = JSON.stringify(wire);
      const first = this._keys.get(key);
      if (first === undefined) {
        const answer = work();
        this._keys.set(key, { request, answer });
        return answer;
      }
      if (first.request !== request) {
        throw new BillingConflictError({ connection: this.name, driver: this.tech, op });
      }
      return first.answer as T;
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
