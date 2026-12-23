import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { networkErrors, type HookSet } from '@leyyo/core';
import type { PaymentNotification } from '@leyyo/payment';
import type { Payout, PayoutEvent } from '../answer.ts';
import {
  PayoutBase,
  type PayoutErrorClass,
  type PayoutOptions,
  type PayoutSettings,
} from '../base.ts';
import type { PayoutHook } from '../hooks.ts';
import { PayoutConflictError } from '../payout-conflict.error.ts';
import { PayoutNotFoundError } from '../payout-not-found.error.ts';
import { PayoutRecipientKindItems, type PayoutRecipientKind } from '../payout-recipient-kind.ts';
import type { PayoutStatus } from '../payout-status.ts';
import type { WirePayoutCreate, WirePayoutNotification } from '../request.ts';
import { PayoutSetup } from '../setup.ts';

/** The options of a memory connection: only those of every driver. */
export type PayoutMemoryOptions = PayoutOptions;

/** A payout the memory connection keeps: what was asked and where it stands. */
export interface PayoutMemoryRecord {
  /** The request as the driver got it, the recipient included. */
  readonly wire: WirePayoutCreate;
  /** The payout as `get` answers it. */
  payout: Payout;
}

/** The setup of `PayoutMemory`: `.configure({})`, `.attach()`. */
export class PayoutMemorySetup extends PayoutSetup<PayoutMemory, PayoutMemoryOptions> {}

/** The header of the signature of a memory notification. */
const SIGNATURE_HEADER = 'memory-signature';

/**
 * A payout connection that keeps its payouts in memory, for the tests of code that sends payouts:
 * no provider, no network. `create` takes every kind of recipient and answers `pending`; a second
 * call with the same idempotency key answers the first payout, with another request
 * `PayoutConflictError`. `settle(id, status)` moves a payout as the provider would,
 * `notificationOf(id)` makes a signed notification that `verify` takes. `failNext(e)` makes the
 * next operation fail, `failOpen(e)` every open until it is cleared, `$testDrop(e)` (only for
 * tests) the pings and operations of the open connection. It has no config: `.configure(...)`
 * takes only options (`leyyo.core.config.no-config` otherwise).
 */
export class PayoutMemory extends PayoutBase<Map<string, PayoutMemoryRecord>> {
  /** Opens at start unless `eager: false` (or the area's `_EAGER` key) says otherwise. */
  static override defaultEager = true;

  readonly recipientKinds: readonly PayoutRecipientKind[] = PayoutRecipientKindItems;

  private readonly _records = new Map<string, PayoutMemoryRecord>();
  /** The payout ids by idempotency key. */
  private readonly _keys = new Map<string, string>();
  private readonly _secret = randomBytes(16).toString('hex');
  private _count = 0;
  private _next: Error | undefined;
  private _openError: Error | undefined;
  private _dropError: Error | undefined;

  /** The setup of a memory connection; `main` without a name. */
  static create(name?: string): PayoutMemorySetup {
    return new PayoutMemorySetup(
      name,
      (settings, n, _library, hooks) => new PayoutMemory(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: PayoutSettings<PayoutMemoryOptions, PayoutMemoryOptions>,
    hooks: HookSet<PayoutHook> | undefined,
  ) {
    super('memory', name, settings, undefined, hooks);
  }

  /** The payouts made so far, oldest first. */
  get records(): readonly PayoutMemoryRecord[] {
    return [...this._records.values()];
  }

  /**
   * Moves a payout as the provider would: `succeeded`, `failed` (with the provider's code as
   * `failure`), `canceled` or `returned`.
   * @throws {PayoutNotFoundError} for an unknown id.
   */
  settle(payoutId: string, status: PayoutStatus, failure?: string): Payout {
    const record = this._get(payoutId, 'settle');
    const { id, amount, fee, reference } = record.payout;
    record.payout = {
      id,
      ...(amount === undefined ? {} : { amount }),
      ...(fee === undefined ? {} : { fee }),
      ...(reference === undefined ? {} : { reference }),
      status,
      providerStatus: status,
      ...(failure === undefined ? {} : { failure }),
    };
    return record.payout;
  }

  /**
   * A notification of where a payout stands, signed as `verify` checks it.
   * @throws {PayoutNotFoundError} for an unknown id.
   */
  notificationOf(payoutId: string): PaymentNotification {
    const { payout } = this._get(payoutId, 'notify');
    this._count++;
    const body = JSON.stringify({
      id: `memory-event-${String(this._count)}`,
      type: `payout.${payout.status}`,
      payoutId: payout.id,
      status: payout.status,
      amount: payout.amount,
      reference: payout.reference,
      failure: payout.failure,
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
   * (`PayoutUnavailableError`); `undefined` lets it open again.
   */
  failOpen(error: Error | undefined): void {
    this._openError = error;
  }

  /**
   * Only for tests: makes the pings and operations of the open connection fail with `error`, as
   * a provider cut off after it opened would (`PayoutUnavailableError`); `undefined` lets it
   * answer again. The connection stays open.
   */
  $testDrop(error: Error | undefined): void {
    this._dropError = error;
  }

  protected open(): Promise<Map<string, PayoutMemoryRecord>> {
    return this._openError === undefined
      ? Promise.resolve(this._records)
      : Promise.reject(this._openError);
  }

  protected disconnect(): Promise<void> {
    return Promise.resolve();
  }

  protected override pingServer(
    native: Map<string, PayoutMemoryRecord>,
    signal: AbortSignal,
  ): Promise<void> {
    return this._dropError === undefined
      ? super.pingServer(native, signal)
      : Promise.reject(this._dropError);
  }

  /** A network error given to `failNext` is mapped as a driver maps it; nothing else has a class. */
  protected errorClassOf(e: unknown): PayoutErrorClass | undefined {
    return networkErrors.isNetwork(e) ? this.classOfNetwork(e) : undefined;
  }

  protected createPayout(
    _native: Map<string, PayoutMemoryRecord>,
    wire: WirePayoutCreate,
  ): Promise<Payout> {
    return this._failing(() => {
      const known = this._keys.get(wire.idempotencyKey);
      if (known !== undefined) {
        const first = this._get(known, 'create');
        if (JSON.stringify(wire) !== JSON.stringify(first.wire)) {
          throw new PayoutConflictError({
            connection: this.name,
            driver: this.tech,
            op: 'create',
          });
        }
        return first.payout;
      }
      this._count++;
      const payout: Payout = {
        id: `memory-${String(this._count)}`,
        status: 'pending',
        providerStatus: 'pending',
        amount: { value: wire.amount.value, currency: wire.amount.currency },
        reference: wire.reference,
      };
      this._records.set(payout.id, { wire, payout });
      this._keys.set(wire.idempotencyKey, payout.id);
      return payout;
    });
  }

  protected readPayout(
    _native: Map<string, PayoutMemoryRecord>,
    payoutId: string,
  ): Promise<Payout> {
    return this._failing(() => this._get(payoutId, 'get').payout);
  }

  protected verifyNotification(
    _native: Map<string, PayoutMemoryRecord>,
    wire: WirePayoutNotification,
  ): Promise<readonly PayoutEvent[]> {
    return this._failing(() => {
      const expected = Buffer.from(this._sign(wire.bytes), 'hex');
      const given = Buffer.from(wire.headers[SIGNATURE_HEADER] ?? '', 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        this.unverified('signature');
      }
      const { occurredAt, ...event } = JSON.parse(wire.text) as Omit<PayoutEvent, 'occurredAt'> & {
        occurredAt: string;
      };
      return [{ ...event, occurredAt: new Date(occurredAt) }];
    });
  }

  /** The hex HMAC-SHA256 of a body with the secret of this connection. */
  private _sign(body: Uint8Array): string {
    return createHmac('sha256', this._secret).update(body).digest('hex');
  }

  /** @throws {PayoutNotFoundError} for an unknown id. */
  private _get(payoutId: string, op: string): PayoutMemoryRecord {
    const record = this._records.get(payoutId);
    if (record === undefined) {
      throw new PayoutNotFoundError({ connection: this.name, driver: this.tech, op });
    }
    return record;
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
