import { networkErrors, type HookSet } from '@leyyo/core';
import {
  BillingFeatureItems,
  BillingSetup,
  type BillingErrorClass,
  type BillingHook,
  type BillingOptions,
  type BillingFeature,
  type BillingSettings,
  type BillingSubscription,
  type WireSubscribe,
} from '@leyyo/billing';
import { BillingMemory, type BillingMemoryRecord } from '@leyyo/billing/testing';

/** An error of the fake library: an HTTP status, or a socket code of Node. */
export type FakeLibraryError = Error & { readonly status?: number; readonly code?: string };

/** A new error of the fake library (tests may create native errors, never extend them). */
export function fakeLibraryError(given: { status?: number; code?: string }): FakeLibraryError {
  return Object.assign(new Error('fake'), given);
}

/**
 * The memory connection with the error mapping of an HTTP driver, features a test may
 * take away, and a gate that holds its next `subscribe`.
 */
export class FakeBilling extends BillingMemory {
  /** What it can do; a test takes features away. */
  override features: readonly BillingFeature[] = BillingFeatureItems;
  /** The next `subscribe` waits for it. */
  gate: Promise<void> | undefined;
  /** When set, `open` waits for it before it gives its client. */
  openGate: Promise<void> | undefined;
  /** How many clients `open` gave, and how many were closed. */
  readonly clients = { opened: 0, closed: 0 };

  static override create(name?: string): BillingSetup<FakeBilling, BillingOptions> {
    return new BillingSetup<FakeBilling, BillingOptions>(
      name,
      (settings, n, _library, hooks) => new FakeBilling(n, settings, hooks),
      undefined,
    );
  }

  protected constructor(
    name: string,
    settings: BillingSettings<BillingOptions, BillingOptions>,
    hooks: HookSet<BillingHook> | undefined,
  ) {
    super(name, settings, hooks);
  }

  protected override async open(): Promise<Map<string, BillingMemoryRecord>> {
    await this.openGate;
    this.clients.opened++;
    return super.open();
  }

  protected override disconnect(): Promise<void> {
    this.clients.closed++;
    return super.disconnect();
  }

  protected override async createSubscription(
    native: Map<string, BillingMemoryRecord>,
    wire: WireSubscribe,
  ): Promise<BillingSubscription> {
    const { gate } = this;
    this.gate = undefined;
    await gate;
    return super.createSubscription(native, wire);
  }

  protected override statusOf(e: unknown): number | undefined {
    const { status } = e as FakeLibraryError;
    return typeof status === 'number' ? status : undefined;
  }

  protected override errorClassOf(e: unknown): BillingErrorClass | undefined {
    const { status } = e as FakeLibraryError;
    if (networkErrors.isNetwork(e)) {
      return this.classOfNetwork(e);
    }
    return typeof status === 'number' ? this.classOfStatus(status) : undefined;
  }
}
