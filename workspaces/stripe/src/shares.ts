import type { WireSplit } from '@leyyo/payment';
import type { StripeFields } from './wire.ts';

/** The start of the metadata key of a seller's share: `split_acct_...`. */
const PREFIX = 'split_';
/** The metadata key of a refund with the idempotency key it was made with. */
const REFUND_KEY = 'split_key';
/** The id of a connected account. */
const ACCOUNT = /^acct_[A-Za-z0-9]+$/;
/** The longest value of a metadata key. */
const MAX_VALUE = 500;

/** A PaymentIntent or a Refund, for the shares its metadata keeps. */
interface StripeKept {
  readonly id?: string;
  readonly status?: string;
  readonly metadata?: Readonly<Record<string, string>> | null;
}

/** A Transfer, with what the driver reads. */
export interface StripeTransfer {
  readonly id?: string;
  readonly amount?: number;
  readonly amount_reversed?: number;
  readonly destination?: string | null;
}

/** The share of a seller: the amount in Stripe's minor units, the application's own id of it. */
export interface StripeShare {
  readonly amount: number;
  readonly reference?: string | undefined;
}

/**
 * The shares of a payment of several sellers. Stripe keeps none, so the PaymentIntent carries them
 * in its metadata and each refund what it takes from whom; what a seller got are the transfers of
 * the payment's `transfer_group`. Nothing is kept in the application.
 */
interface StripeShares {
  /** Whether the seller is a connected account. */
  isAccount(seller: string): boolean;
  /** Whether a metadata key is one of the driver's. */
  isOwnKey(key: string): boolean;
  /** The metadata of the shares; `undefined` when a reference is too long for it. */
  toMetadata(
    splits: readonly WireSplit[],
    amountOf: (split: WireSplit) => number,
  ): StripeFields | undefined;
  /** The metadata of a refund: what it takes from each seller, and its idempotency key. */
  toRefund(
    splits: readonly WireSplit[],
    amountOf: (split: WireSplit) => number,
    key: string,
  ): StripeFields;
  /** The shares of a payment by seller; empty for a payment without them. */
  of(kept: StripeKept): ReadonlyMap<string, StripeShare>;
  /** The refund made with an idempotency key. */
  findRefund<T extends StripeKept>(refunds: readonly T[], key: string): T | undefined;
  /** What the refunds took from a seller; a failed or canceled one took nothing. */
  refundedOf(refunds: readonly StripeKept[], seller: string): number;
  /** The transfers to a seller that were not reversed whole. */
  openOf(transfers: readonly StripeTransfer[], seller: string): readonly StripeTransfer[];
  /** What a transfer still leaves at the seller. */
  leftOf(transfer: StripeTransfer): number;
  /** What a seller holds of the payment. */
  sentOf(transfers: readonly StripeTransfer[], seller: string): number;
}

class StripeSharesImpl implements StripeShares {
  isAccount(seller: string): boolean {
    return ACCOUNT.test(seller);
  }

  isOwnKey(key: string): boolean {
    return key.startsWith(PREFIX);
  }

  toMetadata(
    splits: readonly WireSplit[],
    amountOf: (split: WireSplit) => number,
  ): StripeFields | undefined {
    const entries = splits.map((s): [string, string] => [
      `${PREFIX}${s.seller}`,
      s.reference === undefined ? String(amountOf(s)) : `${String(amountOf(s))} ${s.reference}`,
    ]);
    return entries.some(([, v]) => v.length > MAX_VALUE) ? undefined : Object.fromEntries(entries);
  }

  toRefund(
    splits: readonly WireSplit[],
    amountOf: (split: WireSplit) => number,
    key: string,
  ): StripeFields {
    return {
      ...Object.fromEntries(splits.map((s) => [`${PREFIX}${s.seller}`, String(amountOf(s))])),
      [REFUND_KEY]: key,
    };
  }

  of(kept: StripeKept): ReadonlyMap<string, StripeShare> {
    const shares = new Map<string, StripeShare>();
    for (const [key, value] of Object.entries(kept.metadata ?? {})) {
      const seller = key.slice(PREFIX.length);
      const found = /^(\d+)(?: (.+))?$/su.exec(value);
      if (key.startsWith(PREFIX) && this.isAccount(seller) && found !== null) {
        shares.set(seller, {
          amount: Number(found[1]),
          ...(found[2] === undefined ? {} : { reference: found[2] }),
        });
      }
    }
    return shares;
  }

  findRefund<T extends StripeKept>(refunds: readonly T[], key: string): T | undefined {
    return refunds.find((r) => r.metadata?.[REFUND_KEY] === key);
  }

  refundedOf(refunds: readonly StripeKept[], seller: string): number {
    return refunds
      .filter((r) => r.status !== 'failed' && r.status !== 'canceled')
      .reduce((sum, r) => sum + (this.of(r).get(seller)?.amount ?? 0), 0);
  }

  openOf(transfers: readonly StripeTransfer[], seller: string): readonly StripeTransfer[] {
    return transfers.filter((t) => t.destination === seller && this.leftOf(t) > 0);
  }

  leftOf(transfer: StripeTransfer): number {
    return (transfer.amount ?? 0) - (transfer.amount_reversed ?? 0);
  }

  sentOf(transfers: readonly StripeTransfer[], seller: string): number {
    return this.openOf(transfers, seller).reduce((sum, t) => sum + this.leftOf(t), 0);
  }
}

/** The shares of a payment of several sellers, in Stripe's metadata. */
export const stripeShares: StripeShares = new StripeSharesImpl();
