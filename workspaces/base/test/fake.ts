import { networkErrors, type HookSet } from '@leyyo/core';
import {
  PaymentBase,
  PaymentSetup,
  type Payment,
  type PaymentCheckout,
  type PaymentErrorClass,
  type PaymentFeature,
  type PaymentHook,
  type PaymentOperation,
  type PaymentOptions,
  type PaymentSettings,
  type WireCheckout,
  type WireCreate,
} from '@leyyo/payment';

/** A fake client: what it got, the signals it was given, and what the next call does. */
export interface FakeClient {
  readonly wires: (WireCreate | WireCheckout)[];
  readonly signals: AbortSignal[];
  /** The next call throws it. */
  next?: Error | undefined;
  /** The next call waits for it. */
  gate?: Promise<void> | undefined;
  pings: number;
  isClosed: boolean;
}

/** An error of the fake library: an HTTP status, or a socket code of Node. */
export type FakeLibraryError = Error & { readonly status?: number; readonly code?: string };

/** A new error of the fake library (tests may create native errors, never extend them). */
export function fakeLibraryError(given: { status?: number; code?: string }): FakeLibraryError {
  return Object.assign(new Error('fake'), given);
}

/** The setup of `FakePayment`. */
export class FakeSetup extends PaymentSetup<FakePayment, PaymentOptions> {}

/**
 * A payment driver over the fake client with only `create` and `checkout` (and `cancel` listed
 * without its method), mapped like an HTTP driver, for the tests of the base.
 */
export class FakePayment extends PaymentBase<FakeClient> {
  readonly features: readonly PaymentFeature[] = ['create', 'checkout', 'cancel'];
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  /** When set, `open` waits for it before it gives its client. */
  openGate: Promise<void> | undefined;
  /** Every client `open` gave, in order. */
  readonly openedClients: FakeClient[] = [];

  static create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new FakePayment(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: PaymentSettings<PaymentOptions, PaymentOptions>,
    hooks: HookSet<PaymentHook> | undefined,
  ) {
    super('fake', name, settings, undefined, hooks);
  }

  protected async open(): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      throw this.failOpen;
    }
    await this.openGate;
    const client: FakeClient = { wires: [], signals: [], pings: 0, isClosed: false };
    this.openedClients.push(client);
    return client;
  }

  protected disconnect(native: FakeClient): Promise<void> {
    native.isClosed = true;
    return Promise.resolve();
  }

  protected override pingServer(native: FakeClient): Promise<void> {
    native.pings++;
    return Promise.resolve();
  }

  protected override async createPayment(
    native: FakeClient,
    wire: WireCreate,
    signal: AbortSignal,
  ): Promise<Payment> {
    await this._step(native, signal);
    native.wires.push(wire);
    return {
      id: `fake-${String(native.wires.length)}`,
      status: 'succeeded',
      providerStatus: 'paid',
      amount: { value: wire.amount.value, currency: wire.amount.currency },
    };
  }

  protected override async createCheckout(
    native: FakeClient,
    wire: WireCheckout,
    signal: AbortSignal,
  ): Promise<PaymentCheckout> {
    await this._step(native, signal);
    native.wires.push(wire);
    return { id: `fake-${String(native.wires.length)}`, url: 'https://pay.fake.example/1' };
  }

  protected override statusOf(e: unknown): number | undefined {
    const { status } = e as FakeLibraryError;
    return typeof status === 'number' ? status : undefined;
  }

  protected errorClassOf(e: unknown): PaymentErrorClass | undefined {
    const { status } = e as FakeLibraryError;
    if (networkErrors.isNetwork(e)) {
      return this.classOfNetwork(e);
    }
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }

  private async _step(native: FakeClient, signal: AbortSignal): Promise<void> {
    native.signals.push(signal);
    const { next, gate } = native;
    native.next = undefined;
    native.gate = undefined;
    await gate;
    if (next !== undefined) {
      throw next;
    }
  }
}

/** `FakePayment` of a provider without idempotency keys. */
export class KeylessPayment extends FakePayment {
  override readonly idempotentOperations: readonly PaymentOperation[] = [];

  static override create(name?: string): FakeSetup {
    return new FakeSetup(
      name,
      (settings, n, _library, hooks) => new KeylessPayment(n, settings, hooks),
      undefined,
    );
  }
}
