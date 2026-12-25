import { networkErrors, type HookSet } from '@leyyo/core';
import {
  PayoutSetup,
  type Payout,
  type PayoutErrorClass,
  type PayoutHook,
  type PayoutOptions,
  type PayoutRecipientKind,
  type PayoutSettings,
  type WirePayoutCreate,
} from '@leyyo/payment-payout';
import { PayoutMemory, type PayoutMemoryRecord } from '@leyyo/payment-payout/testing';

/** An error of the fake library: an HTTP status, or a socket code of Node. */
export type FakeLibraryError = Error & { readonly status?: number; readonly code?: string };

/** A new error of the fake library (tests may create native errors, never extend them). */
export function fakeLibraryError(given: { status?: number; code?: string }): FakeLibraryError {
  return Object.assign(new Error('fake'), given);
}

/**
 * The memory connection with the error mapping of an HTTP driver, the kinds of recipient of a
 * provider that pays wallets only, and a gate that holds its next `create`.
 */
export class FakePayout extends PayoutMemory {
  override readonly recipientKinds: readonly PayoutRecipientKind[] = ['email', 'account-id'];
  /** The next `create` waits for it. */
  gate: Promise<void> | undefined;
  /** When set, `open` waits for it before it gives its client. */
  openGate: Promise<void> | undefined;
  /** How many clients `open` gave, and how many were closed. */
  readonly clients = { opened: 0, closed: 0 };

  static override create(name?: string): PayoutSetup<FakePayout, PayoutOptions> {
    return new PayoutSetup<FakePayout, PayoutOptions>(
      name,
      (settings, n, _library, hooks) => new FakePayout(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: PayoutSettings<PayoutOptions, PayoutOptions>,
    hooks: HookSet<PayoutHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override async open(): Promise<Map<string, PayoutMemoryRecord>> {
    await this.openGate;
    this.clients.opened++;
    return super.open();
  }

  protected override disconnect(): Promise<void> {
    this.clients.closed++;
    return super.disconnect();
  }

  protected override async createPayout(
    native: Map<string, PayoutMemoryRecord>,
    wire: WirePayoutCreate,
  ): Promise<Payout> {
    const { gate } = this;
    this.gate = undefined;
    await gate;
    return super.createPayout(native, wire);
  }

  protected override statusOf(e: unknown): number | undefined {
    const { status } = e as FakeLibraryError;
    return typeof status === 'number' ? status : undefined;
  }

  protected override errorClassOf(e: unknown): PayoutErrorClass | undefined {
    const { status } = e as FakeLibraryError;
    if (networkErrors.isNetwork(e)) {
      return this.classOfNetwork(e);
    }
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }
}
